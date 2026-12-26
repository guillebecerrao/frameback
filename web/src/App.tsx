import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { BrandChips } from "./components/BrandChips";
import { unmuteComment } from "./lib/muted";
import { holdReload } from "./lib/freshness";
import { FREED_LOCKED } from "./lib/space";
import type { ReviewBundle, ReviewSummary, Waveform } from "@core/api";
import type { Comment, CommentPatch, HumanStatus, Review, ScriptTarget, TimeSpan, TimelineItem } from "@core/schema";
import { resolveTargetTime } from "@core/script";
import { canAcceptInState } from "./lib/script-proposals";
import { api } from "./api/client";
import { Composer, LockedComposer, type ComposerPayload } from "./components/Composer";
import { ActionBar } from "./components/ActionBar";
import { CommentIcon, SendIcon } from "./components/icons";
import { CommentsPanel } from "./components/CommentsPanel";
import { HelpOverlay, ProcessDialog } from "./components/Dialogs";
import { MobileTimeline } from "./components/MobileTimeline";
import { Player } from "./components/Player";
import { Sheet, type SheetTab } from "./components/Sheet";
import { Timeline } from "./components/Timeline";
import { LiveOptions, type Live } from "./components/LiveOptions";
import { useVolumes } from "./hooks/useVolumes";
import { ReopenedBanner, TopBar, UnsentOnFinal, processState, useApprovedAsFinal } from "./components/TopBar";
import { CoverBanner } from "./components/CoverBanner";
import { FreedNotice } from "./components/FreeSpace";
import { hasSomethingToProcess, openWork, pendingCover } from "./lib/videoCover";
import { sentNotice } from "./lib/finalState";
import { useMediaQuery } from "./hooks/useMediaQuery";
import { useReview, type ReviewApi } from "./hooks/useReview";
import { usePresence } from "./hooks/usePresence";
import { useToasts } from "./hooks/useToasts";
import { useVideo } from "./hooks/useVideo";
import { buildAnchor, entityRef, objectTarget, type Draft, type Marks } from "./lib/anchor";
import { canEdit, isGeneral, isResolved } from "./lib/comments";
import { captureSnapshot } from "./lib/snapshot";
import { LS_PANEL_MAX, LS_PANEL_RATIO, LS_TIMELINE_MAX_RATIO, DRAWER_QUERY, MOBILE_QUERY, SPLIT_MIN_WIDTH, SPLIT_QUERY, effectiveMode, layoutKey } from "./lib/layout";
import { usePhoneLayout } from "./hooks/usePhoneLayout";
import { FramedApp } from "./components/AppShell";
import { useFrameProbe } from "./hooks/useFrameProbe";
import { isAdjustingRegion, regionPhase, type RegionEvent, type RegionPhase } from "./lib/regionDraft";
import { useLayoutState } from "./hooks/useLayoutState";
import { ScriptPane } from "./components/ScriptPane";
import { commentOnScriptSelection } from "./lib/script-selection";
import { getHighlightState, subscribeHighlight, unlockHighlight } from "./lib/script-highlight";
import type { ScriptFocus } from "./components/ScriptComments";
import { resolveScriptDoc } from "./lib/script-view";
import { animationBlocks } from "./lib/animations";
import { PostReview } from "./components/PostReview";
import { ReturnToLong, useStartAt } from "./components/ReelsLane";
import { SplitLayout } from "./components/SplitLayout";
import { CoverReview } from "./components/CoverReview";
import type { SheetSnap } from "./lib/sheet";
import { FALLBACK_FPS, frameCenter, frameIndex } from "./lib/time";

const NO_MARKS: Marks = { in: null, out: null };
/** A fragment of the script text (written script or transcript words): its composer is anchored under the highlight. */
const isFragment = (t: ScriptTarget | null | undefined) => t?.kind === "text" || t?.kind === "transcript";
const TL_HEIGHT_KEY = "frameback.timelineHeight";

/** Height a timeline needs to show every lane, capped to a share of the window. */
function autoHeight(laneCount: number, hasWave: boolean): number {
  const need = 40 + 26 + 30 + (hasWave ? 40 : 0) + laneCount * 28 + 12;
  return Math.max(200, Math.min(need, Math.round(window.innerHeight * 0.45)));
}

/** The height the viewer chose, or null to size from the lanes. */
function readStoredHeight(): number | null {
  try {
    const raw = localStorage.getItem(TL_HEIGHT_KEY);
    const v = Number(raw);
    return raw != null && Number.isFinite(v) && v >= 120 ? v : null;
  } catch {
    return null;
  }
}

export function App() {
  // EP-006 N4: the owner / local client with a projects root gets the project frame around the same review view;
  // a reviewer link (403), a bare `frameback open` and any failure get the review view exactly as before.
  const probe = useFrameProbe();
  if (probe.status === "loading") return <Splash title="Loading…" />;
  if (probe.status === "down") {
    return (
      <Splash title="Cannot reach Frameback" text={probe.message}>
        <p><button type="button" className="btn primary" onClick={probe.retry}>Try again</button></p>
      </Splash>
    );
  }
  if (probe.status === "frame") {
    return <FramedApp data={probe.data} renderReview={(rid) => <ReviewLoader rid={rid} />} splash={(title, text) => <Splash title={title} text={text} />} />;
  }
  const rid = new URLSearchParams(location.search).get("r");
  return rid ? <ReviewLoader rid={rid} /> : <ReviewChooser />;
}

// ------------------------------------------------------------------ entry states ----

function ReviewChooser() {
  const [list, setList] = useState<ReviewSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.listReviews().then((reviews) => {
      if (reviews.length === 1) location.replace(`/?r=${encodeURIComponent(reviews[0].rid)}`);
      else setList(reviews);
    }, (e: Error) => setError(e.message));
  }, []);

  if (error) return <Splash title="Cannot reach Frameback" text={error} />;
  if (!list) return <Splash title="Loading…" />;
  if (list.length === 0) {
    return <Splash title="No review open" text="Run `frameback open <video>` to start reviewing a video, or `frameback serve --root <folder>` to browse your projects here." />;
  }
  return (
    <Splash title="Choose a review">
      <ul className="chooser">
        {list.map((r) => (
          <li key={r.rid}>
            <a href={`/?r=${encodeURIComponent(r.rid)}`}>
              <strong>{r.videoName}</strong>
              <span className="muted">{r.state} · {r.counts.total} comments</span>
            </a>
          </li>
        ))}
      </ul>
    </Splash>
  );
}

function Splash({ title, text, children }: { title: string; text?: string; children?: React.ReactNode }) {
  return (
    <div className="splash">
      <div className="brand"><span className="brand-mark" aria-hidden /><span className="brand-name">Frameback</span></div>
      <h1>{title}</h1>
      {text && <p>{text}</p>}
      {children}
    </div>
  );
}

function ReviewLoader({ rid }: { rid: string }) {
  const review = useReview(rid);
  const { data } = review;
  if (data.status === "loading") return <Splash title="Loading review…" />;
  if (data.status === "error") return <Splash title="Cannot open this review" text={data.message} />;
  // EP-004: each publishing asset has its own review view: covers side by side (BL-059), post text (BL-060)
  if (data.review.subject?.kind === "image-set") return <CoverReview rid={rid} bundle={data.bundle} review={data.review} comments={data.comments} live={data.live} api={review} />;
  if (data.review.subject?.kind === "post") return <PostReview key={rid} rid={rid} bundle={data.bundle} review={data.review} comments={data.comments} live={data.live} api={review} />;
  if (data.review.subject && data.review.subject.kind !== "video") return <AssetReviewPlaceholder bundle={data.bundle} review={data.review} comments={data.comments} />;
  return <ReviewView rid={rid} bundle={data.bundle} review={data.review} comments={data.comments} live={data.live} api={review} />;
}

/** An image-set or post review opened in a UI that does not have its viewer yet: names and counts as plain text. */
function AssetReviewPlaceholder({ bundle, review, comments }: { bundle: ReviewBundle; review: Review; comments: Comment[] }) {
  useEffect(() => { document.title = `${review.id} · Frameback`; }, [review.id]);
  const asset = bundle.asset;
  const kind = review.subject?.kind === "post" ? "post text" : "covers";
  return (
    <Splash title={review.id} text={`This review is about ${kind}. Its viewer is not available in this version of Frameback yet.`}>
      {asset?.kind === "image-set" && (
        <ul className="chooser">
          {asset.variants.map((v) => (
            <li key={v.id}><span className="muted">{v.id.toUpperCase()} · {v.name}{v.missing ? " · missing file" : ""}{asset.choice?.variant === v.id ? " · ★ chosen" : ""}</span></li>
          ))}
        </ul>
      )}
      {asset?.kind === "post" && <p className="muted">{asset.name}{asset.error ? ` · ${asset.error.reason}` : ` · ${asset.blocks.length} blocks`}</p>}
      <p className="muted">{review.state} · {comments.length} comments</p>
    </Splash>
  );
}

// ------------------------------------------------------------------- review view ----

interface ViewProps {
  rid: string;
  bundle: ReviewBundle;
  review: Review;
  comments: Comment[];
  live: boolean;
  api: ReviewApi;
}

function ReviewView({ rid, bundle, review, comments, live, api: store }: ViewProps) {
  const toasts = useToasts();
  const presence = usePresence(rid, `${review.state}:${comments.length}:${comments.reduce((m, c) => (c.updatedAt > m ? c.updatedAt : m), "")}`);
  const fps = review.video.fps ?? FALLBACK_FPS;
  const video = useVideo(fps, review.video.duration ?? bundle.timeline?.duration ?? null);
  const duration = video.duration || review.video.duration || bundle.timeline?.duration || 0;
  const editable = canEdit(review.state) && !bundle.freed; // EP-009: no new round from a version whose file is gone
  // general comments (BL-080) are about the whole video: no marker on either timeline
  const timelineComments = useMemo(() => comments.filter((c) => !isGeneral(c)), [comments]);
  const { landscape, keyboardOpen, w: vpW, h: vpH } = usePhoneLayout();
  const mobile = useMediaQuery(MOBILE_QUERY) || landscape;
  // Script layout (BL-036): desktop and tablet only; the phone shows the script as a Sheet tab instead.
  const hasScript = useMemo(() => !!resolveScriptDoc(bundle.script, bundle.timeline), [bundle.script, bundle.timeline]);
  const layout = useLayoutState(hasScript);
  const splitFits = useMediaQuery(SPLIT_QUERY);
  const drawerLayout = useMediaQuery(DRAWER_QUERY);
  const mode = effectiveMode(layout.mode, splitFits ? SPLIT_MIN_WIDTH : 0);
  const drawer = drawerLayout && mode !== "video";
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [draft, setDraft] = useState<Draft | null>(null);
  // BL-161: an open comment (a drawn region, a range, even without text) holds back the reload of an older page
  const composing = draft != null;
  useEffect(() => (composing ? holdReload("comment") : undefined), [composing]);
  const [marks, setMarks] = useState<Marks>(NO_MARKS);
  const [regionTool, setRegionTool] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [scriptFocus, setScriptFocus] = useState<ScriptFocus | null>(null);
  const [hideResolved, setHideResolved] = useState(false);
  const [waveform, setWaveform] = useState<Waveform | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  // BL-170: what a toggled checkbox answered, until the bundle says it too
  const [toggled, setToggled] = useState<Live | null>(null);
  useEffect(() => setToggled(null), [bundle.live?.fp]);
  const liveNow = toggled ?? bundle.live ?? null;
  const volumes = useVolumes(rid, setToggled); // BL-176
  const [showProcess, setShowProcess] = useState(false);
  const approvedAsFinal = useApprovedAsFinal(bundle);
  const carries = bundle.timeline?.cover ?? null;
  const proc = processState(review.state, approvedAsFinal, !!pendingCover(comments, carries), hasSomethingToProcess(openWork(comments, carries)), !!bundle.freed); // BL-100, BL-105, BL-141
  const [sheetSnap, setSheetSnap] = useState<SheetSnap>("peek");
  const [sheetTab, setSheetTab] = useState("comments");
  const [tlHeight, setTlHeight] = useState(() => readStoredHeight() ?? autoHeight(bundle.timeline?.tracks.length ?? 0, true));
  const [rphase, setRphase] = useState<RegionPhase>("idle");
  const rdo = useCallback((e: RegionEvent) => setRphase((p) => regionPhase(p, e)), []);
  const draftCounter = useRef(0);
  const draftBody = useRef("");
  const discardArmedAt = useRef(0);

  useEffect(() => { document.title = `${bundle.videoName} · Frameback`; }, [bundle.videoName]);

  // Persist the timeline height as a per-viewer convenience, only once the viewer resized it.
  const resizeTimeline = useCallback((h: number) => {
    setTlHeight(h);
    try { localStorage.setItem(TL_HEIGHT_KEY, String(Math.round(h))); } catch { /* storage unavailable */ }
  }, []);

  // Waveform is optional: no ffmpeg on the server means no lane.
  const audioTracks = bundle.freed ? undefined : liveNow?.tracks; // BL-174: their lanes replace the single waveform
  useEffect(() => {
    if (!duration || mobile || audioTracks?.length) return; // the phone layout has no waveform lane
    let cancelled = false;
    void api.waveform(rid, Math.min(20000, Math.ceil(duration * 50))).then((w) => { if (!cancelled) setWaveform(w); });
    return () => { cancelled = true; };
  }, [rid, Math.round(duration), mobile, !!audioTracks?.length]);

  // Report what the browser learned about the video when the server could not probe it.
  const reported = useRef(false);
  useEffect(() => {
    const v = review.video;
    if (reported.current || !video.duration || !video.size.w || (v.duration && v.width && v.height)) return;
    reported.current = true;
    api.videoInfo(rid, { duration: video.duration, width: video.size.w, height: video.size.h })
      .then(store.applyReview, () => { /* best effort */ });
  }, [rid, review.video, video.duration, video.size.w, video.size.h, store.applyReview]);

  useEffect(() => { if (video.playing) setFocusId(null); }, [video.playing]);

  // ---- navigation
  const seek = useCallback((t: number) => video.seek(frameCenter(frameIndex(t, fps), fps)), [video, fps]);

  useStartAt(video.size.w > 0, seek); // BL-126: back from a reel, at the moment it was opened from

  // ---- anchoring
  const startComposing = (patch: Partial<Draft> = {}) => {
    if (!editable) return;
    video.pause();
    // On the phone the composer lives in the Comments tab of the sheet: bring it into view. A comment started from
    // the script keeps the Script tab: the phone composer is its own surface above the sheet.
    if (!(mobile && (patch.target || patch.region || draft?.region)) && !landscape) {
      setSheetTab("comments");
      setSheetSnap((s) => (s === "peek" ? "half" : s));
    }
    // a fragment of the script gets its own card under the highlighted text: the comments drawer would cover the script
    if (mobile || !isFragment(patch.target)) setDrawerOpen(true);
    rdo("comment");
    setDraft((d) => {
      if (d) return { ...d, ...patch };
      const now = video.time.get();
      // In and Out: that range. Only In set and the playhead is past it: In to the playhead.
      const range = marks.in != null && marks.out != null && marks.out > marks.in;
      const inToHead = !range && marks.in != null && marks.out == null && now > marks.in;
      return {
        id: ++draftCounter.current,
        start: range || inToHead ? marks.in! : now,
        end: range ? marks.out : inToHead ? now : null,
        region: null,
        entity: null,
        ...patch,
      };
    });
    setMarks(NO_MARKS);
  };

  const cancelComposing = () => {
    unlockHighlight();
    draftBody.current = "";
    setDraft(null);
    setMarks(NO_MARKS);
    setRegionTool(false);
    rdo("end");
  };

  const setMark = (which: "in" | "out") => {
    if (!editable) return;
    const t = video.time.get();
    if (draft?.target || draft?.scope) return; // a script target owns the time; a general comment has none
    if (draft) {
      setDraft(which === "in"
        ? { ...draft, start: t, end: draft.end != null && draft.end > t ? draft.end : null }
        : { ...draft, end: t > draft.start ? t : null });
      return;
    }
    setMarks((m) => {
      const next = { ...m, [which]: t };
      return next.in != null && next.out != null && next.out <= next.in ? (which === "in" ? { in: t, out: null } : { in: null, out: t }) : next;
    });
  };

  const onRange = (start: number, end: number) => {
    if (!editable) return;
    if (draft?.target || draft?.scope) return seek(start);
    if (draft) setDraft({ ...draft, start, end });
    else setMarks({ in: start, out: end });
    seek(start);
  };

  const onPickEntity = (trackId: string, item: TimelineItem) => {
    const track = bundle.timeline?.tracks.find((t) => t.id === trackId);
    seek(item.start);
    if (!track) return;
    if (!editable) { lockedHint(); return; }
    if (draft?.target || draft?.scope) return; // a script target owns the time / a general comment has none: no entity on top of it
    startComposing({ start: item.start, end: item.end != null && item.end > item.start ? item.end : null, entity: entityRef(track, item) });
  };

  const onRegion = (region: Draft["region"]) => {
    if (!editable || draft?.timeless) return; // no time, no region
    if (!region) {
      if (draft) setDraft({ ...draft, region: null });
      return;
    }
    if (!mobile) { startComposing({ region }); setRegionTool(false); return; }
    // Phone (BL-029 r2): the region stays on the frame with handles and a bar; the composer opens on "Comment".
    setRegionTool(false);
    if (draft) {
      setDraft({ ...draft, region });
      rdo(draft.region ? "adjust" : "draw");
      return;
    }
    video.pause();
    const now = video.time.get();
    const range = marks.in != null && marks.out != null && marks.out > marks.in;
    setDraft({ id: ++draftCounter.current, start: range ? marks.in! : now, end: range ? marks.out : null, region, entity: null });
    setMarks(NO_MARKS);
    rdo("draw");
  };
  const redrawRegion = () => { setDraft(null); rdo("redraw"); setRegionTool(true); };

  const focusComment = (c: Comment) => {
    setFocusId(c.id);
    video.pause();
    if (c.anchor.time) seek(c.anchor.time.start);
    const target = c.anchor.target;
    if (target && !target.missing) setScriptFocus((f) => ({ n: (f?.n ?? 0) + 1, commentId: c.id, target, time: c.anchor.time ?? null }));
  };

  // ---- general comment about the whole video (BL-080): no time, no target, no snapshot, no timeline marker
  const startGeneral = () => {
    if (!editable) { lockedHint(); return; }
    startComposing({ scope: "video", timeless: true, start: 0, end: null, region: null, entity: null, target: null });
  };

  // ---- commenting from the script (BL-038)
  const commentOnTarget = (target: ScriptTarget, selection?: TimeSpan | null) => {
    if (!editable) { lockedHint(); return; }
    const doc = resolveScriptDoc(bundle.script, bundle.timeline);
    const span = doc ? resolveTargetTime(doc.script, target, { timeline: bundle.timeline, selection }) : null;
    if (span) seek(span.start);
    startComposing({
      start: span?.start ?? 0, end: span && span.end != null && span.end > span.start ? span.end : null,
      region: null, entity: null, target, timeless: !span,
    });
  };
  /** BL-082: an edge of the fragment moved while its composer is open: the draft follows, the typed text stays */
  const retargetDraft = (target: ScriptTarget, selection?: TimeSpan | null) => {
    const doc = resolveScriptDoc(bundle.script, bundle.timeline);
    const span = doc ? resolveTargetTime(doc.script, target, { timeline: bundle.timeline, selection }) : null;
    setDraft((d) => (d && isFragment(d.target) ? {
      ...d, target, timeless: !span, start: span?.start ?? 0, end: span && span.end != null && span.end > span.start ? span.end : null,
    } : d));
  };
  /** A badge or a card was picked in the script: show the comment in the panel (drawer / sheet tab). */
  const showCommentFromScript = (id: string) => {
    const c = comments.find((x) => x.id === id);
    if (!c) return;
    if (mobile) { setSheetTab("comments"); setSheetSnap((s) => (s === "peek" ? "half" : s)); }
    else setDrawerOpen(true);
    focusComment(c);
  };
  // ---- Animations row (BL-079): the script's animations (or the timeline-derived ones) as blocks to comment on
  const animations = useMemo(() => animationBlocks(resolveScriptDoc(bundle.script, bundle.timeline)?.script), [bundle.script, bundle.timeline]);
  const commentOnAnimation = (id: string) => {
    if (!editable) { lockedHint(); return; }
    const doc = resolveScriptDoc(bundle.script, bundle.timeline);
    if (doc && doc.script.animations.some((a) => a.id === id)) commentOnTarget(objectTarget(doc.script, "animation", id, doc.auto));
  };
  const scriptProps = {
    rid, script: bundle.script, status: bundle.scriptStatus, warnings: review.script?.warnings, timeline: bundle.timeline, fps, video, onSeek: seek,
    comments, editable, onComment: commentOnTarget, onRetarget: retargetDraft, onFocusComment: showCommentFromScript, focus: scriptFocus,
    onAcceptProposal: (id: string, revision: number) => void acceptProposal(id, revision), canAcceptProposals: canAcceptInState(review.state),
  };

  // ---- mutations
  const guard = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      toasts.error(err);
      return undefined;
    }
  };

  // BL-163: "Don't mute" from a speaker lane, a structured request to the agent (owner and local only)
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    let live = true;
    api.me().then((me) => live && setOwner(me.principal !== "reviewer"), () => live && setOwner(false));
    return () => { live = false; };
  }, []);
  const unmute = async (speaker: string, label: string, range: { start: number; end: number } | null) => {
    const created = await guard(() => api.createComment(rid, { comment: unmuteComment(speaker, label, range), snapshotDataUrl: null }));
    if (created) {
      store.applyComment(created);
      setFocusId(created.id);
      toasts.info(`Asked not to mute ${label}${range ? " there" : " in this piece"} (${created.id}).`);
    }
  };
  const onUnmute = owner && editable ? unmute : undefined;

  const sendComment = async (payload: ComposerPayload) => {
    if (!draft) return;
    const current = draft;
    video.pause();
    if (!current.timeless) await video.seekAndWait(current.start);
    const snapshot = video.element && !current.timeless ? captureSnapshot(video.element, current.region) : null;
    const created = await guard(() => api.createComment(rid, {
      comment: { anchor: buildAnchor(current, fps, bundle.timeline), ...payload },
      snapshotDataUrl: snapshot,
    }));
    if (created) {
      store.applyComment(created);
      cancelComposing();
      setFocusId(created.id);
      // BL-127: on a closed final it goes out only after reopening (the notice next to Process review offers it)
      toasts.info(approvedAsFinal && !proc.enabled ? `Comment ${created.id} saved. Reopen this final to send it to the agent.` : `Comment ${created.id} sent. The agent can see it now.`);
    }
  };

  const patchComment = async (id: string, patch: CommentPatch) => {
    const c = await guard(() => api.patchComment(rid, id, patch));
    if (c) store.applyComment(c);
  };
  const deleteComment = async (id: string) => {
    const c = await guard(() => api.deleteComment(rid, id));
    if (c) store.applyComment(c);
  };
  const setStatus = async (id: string, status: HumanStatus) => {
    const c = await guard(() => api.setStatus(rid, id, status));
    if (c) store.applyComment(c);
  };
  const reply = async (id: string, text: string, about?: { path: string }) => {
    const c = await guard(() => api.reply(rid, id, text, about));
    if (c) store.applyComment(c);
  };
  /** BL-041: the reviewer accepts a script change proposal (it lands in the next version; the frozen script stays) */
  const acceptProposal = async (id: string, revision: number) => {
    const c = await guard(() => api.acceptProposal(rid, id, revision));
    if (c) { store.applyComment(c); toasts.info(`Accepted. The agent will apply it in the next version.`); }
  };

  const submit = async () => {
    const r = await guard(() => api.submit(rid));
    if (r) {
      store.applyReview(r);
      cancelComposing();
      setShowProcess(false);
    }
  };
  // delivered/closed stay read-only only once a newer version exists; otherwise this is still the latest cut
  const canReopen = !bundle.freed && review.state !== "reviewing" && !((review.state === "delivered" || review.state === "closed") && bundle.next);
  const lockedHint = () =>
    toasts.info(bundle.freed ? FREED_LOCKED : canReopen ? "Comments are locked for this review. Use “Reopen review” in the comments panel to comment again." : "Comments are locked for this review.");
  const reopen = async () => {
    const r = await guard(() => api.reopen(rid));
    if (r) store.applyReview(r);
  };

  // ---- keyboard (always reads the latest handlers through a ref)
  const setBody = useCallback((t: string) => { draftBody.current = t; }, []);
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (document.querySelector('[aria-modal="true"]')) return;
    const target = e.target as HTMLElement;
    const typing = target.matches("input, textarea, select, [contenteditable='true']");
    if (e.key === "Escape") {
      // Never throw away typed text with a reflex Esc: the first one only leaves the field, the next one asks.
      if (draft && draftBody.current.trim()) {
        e.preventDefault();
        if (typing) target.blur();
        else if (Date.now() - discardArmedAt.current < 2500) { discardArmedAt.current = 0; cancelComposing(); }
        else { discardArmedAt.current = Date.now(); toasts.info("Press Esc again to discard this comment."); }
        return;
      }
      if (draft || regionTool || marks.in != null || marks.out != null) {
        cancelComposing();
        e.preventDefault();
      } else if (drawer && drawerOpen) {
        setDrawerOpen(false);
        e.preventDefault();
      }
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (target.getAttribute("role") === "separator") return; // the divider owns the arrow keys
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const handled = (fn: () => void) => { e.preventDefault(); fn(); };
    if (key === " " && target.matches("button, a")) target.blur();
    if (!mobile) {
      const next = layoutKey(key, { mode: layout.mode, ratio: layout.ratio });
      if (next) return handled(() => layout.apply(next));
      if (key === "p") return handled(() => setDrawerOpen((o) => !o));
    }
    switch (key) {
      case " ": case "k": return handled(video.toggle);
      case "ArrowLeft": return handled(() => (e.shiftKey ? video.nudge(-1) : video.step(-1)));
      case "ArrowRight": return handled(() => (e.shiftKey ? video.nudge(1) : video.step(1)));
      case "j": return handled(() => video.nudge(-2));
      case "l": return handled(video.forward);
      case "m": return handled(video.toggleMute);
      case "Home": return handled(() => seek(0));
      case "End": return handled(() => seek(duration));
      case "c": return handled(() => { if (editable && commentOnScriptSelection()) return; if (editable) startComposing(); else lockedHint(); });
      case "i": return handled(() => setMark("in"));
      case "o": return handled(() => setMark("out"));
      case "x": return handled(() => setMarks(NO_MARKS));
      case "r": return handled(() => editable && setRegionTool((on) => !on));
      case "?": return handled(() => setShowHelp(true));
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Frameback's highlight of script text (live selection, touch selection, or the fragment being commented) and the
  // time it covers: shown on the timeline while selecting and composing, like a range comment
  const scriptSpan = useSyncExternalStore(subscribeHighlight, () => getHighlightState().span, () => null);
  const draftTarget = draft?.target ?? null;
  useEffect(() => { if (!isFragment(draftTarget)) unlockHighlight(); }, [draftTarget]);
  const selection = draft
    ? { start: draft.start, end: draft.end }
    : scriptSpan ? { start: scriptSpan.start, end: scriptSpan.end ?? null }
    : marks.in != null ? { start: marks.in, end: marks.out }
    : marks.out != null ? { start: marks.out, end: null } : null;

  const composer = !editable
    ? <LockedComposer freed={!!bundle.freed} state={review.state} final={approvedAsFinal} canReopen={canReopen} onReopen={reopen} />
    : draft && !(mobile && isAdjustingRegion(rphase)) && (
      <Composer
        key={draft.id}
        draft={draft}
        fps={fps}
        timeline={bundle.timeline}
        onChange={setDraft}
        onSend={sendComment}
        onCancel={cancelComposing}
        onBody={setBody}
        compact={mobile}
        floating={!mobile && isFragment(draft.target)}
        minimized={mobile && rphase === "minimized"}
        onMinimize={() => rdo("minimize")}
        onRestore={() => rdo("restore")}
        duration={duration || undefined}
        onNudge={seek}
      />
    );
  const floatingComposer = !mobile && editable && draft && isFragment(draft.target);

  const commentsPanel = (
    <CommentsPanel
      rid={rid}
      comments={comments}
      fps={fps}
      state={review.state}
      focusId={focusId}
      composer={(mobile && editable) || floatingComposer ? null : composer}
      hideResolvedOnTimeline={hideResolved}
      onHideResolvedOnTimeline={setHideResolved}
      draftId={editable && draft ? draft.id : null}
      onFocus={focusComment}
      onPatch={patchComment}
      onDelete={deleteComment}
      onStatus={setStatus}
      onReply={reply}
      embedded={mobile}
      script={bundle.script}
      onAcceptProposal={acceptProposal}
      onGeneralComment={bundle.freed ? undefined : startGeneral}
    />
  );

  // Bottom-sheet panels on the phone. Adding a panel (Script, Covers…) is one more entry here.
  const sheetTabs: SheetTab[] = [
    { id: "comments", label: "Comments", badge: comments.length, render: () => commentsPanel },
    { id: "script", label: "Script", render: () => <ScriptPane {...scriptProps} surface="sheet" /> },
  ];

  // Landscape phone: nothing floats over the picture (BL-028 r3), so there is no auto-hide; the panel splits the screen.
  const landscapeActions = (
    <>
      <button className={`icon-btn ls-comments${sheetSnap !== "peek" ? " on" : ""}`} onClick={() => setSheetSnap((s) => (s === "peek" ? "half" : "peek"))} aria-expanded={sheetSnap !== "peek"} aria-label="Comments">
        <CommentIcon />{comments.length > 0 && <span className="count">{comments.length}</span>}
      </button>
      <button className="icon-btn ls-add" onClick={() => (editable ? startComposing() : lockedHint())} disabled={!!bundle.freed} aria-label="Comment here" title={bundle.freed ? FREED_LOCKED : "Comment at the playhead"}>+</button>
      <button className="icon-btn ls-send" onClick={() => setShowProcess(true)} disabled={!proc.enabled} title={proc.enabled ? undefined : proc.title} aria-label="Submit round"><SendIcon /></button>
    </>
  );
  const livePlaylist = bundle.freed ? null : liveNow?.playlist ?? null; // BL-169 C1: a round version, no file
  const videoUrl = bundle.freed || livePlaylist ? "" : bundle.videoUrl; // EP-009: nothing to load
  const player = (
    <Player
      video={video}
      videoUrl={videoUrl}
      live={livePlaylist}
      fps={fps}
      comments={comments}
      focusId={focusId}
      region={draft?.region ?? null}
      regionTool={regionTool && editable && !draft?.timeless}
      canAnnotate={editable && !draft?.timeless}
      marks={marks}
      onRegion={onRegion}
      onToggleRegionTool={() => setRegionTool((on) => !on)}
      onComment={() => startComposing()}
      compact={mobile}
      regionBar={mobile && editable && draft && isAdjustingRegion(rphase) ? { onComment: () => startComposing(), onRedraw: redrawRegion, onCancel: cancelComposing } : null}
      extraControls={landscape ? landscapeActions : undefined}
    />
  );
  const focusById = (id: string) => { const c = comments.find((x) => x.id === id); if (c) focusComment(c); };

  return (
    <div className={`app${mobile ? " is-mobile" : ""}${landscape ? " is-landscape" : ""}${landscape && sheetSnap !== "peek" ? " panel-open" : ""}${keyboardOpen ? " kb-open" : ""}${mobile && !landscape && sheetSnap === "full" ? " sheet-full" : ""}`} style={landscape ? ({ "--ls-panel-w": `${Math.round(Math.min(vpW * LS_PANEL_RATIO, LS_PANEL_MAX))}px`, "--ls-tl-max": `${Math.floor(vpH * LS_TIMELINE_MAX_RATIO)}px` } as React.CSSProperties) : undefined}>
      <TopBar bundle={bundle} review={review} comments={comments} live={live} compact={mobile} presence={approvedAsFinal && (review.state === "submitted" || review.state === "processing") ? null : presence} onProcess={() => setShowProcess(true)} onHelp={() => setShowHelp(true)} />
      {/* Every notice goes in here: on the phone they share one area that scrolls when there is no room (BL-120, styles.css). */}
      <div className="notices">
      <ReturnToLong rid={rid} />
      {bundle.freed && <FreedNotice freed={bundle.freed} what="video" />}
      <CoverBanner carries={carries} reviewState={review.state} comments={comments} canProcess={proc.enabled} onProcess={() => setShowProcess(true)} />
      {bundle.videoStatus?.changed && (
        <div className="banner warn" role="alert">
          <span>
            <strong>This video changed after you opened it.</strong> The file was replaced under the same name, so the times of your comments may not match what you now see.
            Ask for the new cut as a new version (<code>_v2</code>…) instead of overwriting.
          </span>
        </div>
      )}
      {(bundle.aspect?.warnings.length ?? 0) > 0 && (
        <div className="banner warn" role="status" data-testid="aspect-warning">
          <span>
            <strong>Aspect ratio.</strong> {bundle.aspect!.warnings.join(" ")}
          </span>
        </div>
      )}
      {review.state === "reviewing" && <ReopenedBanner bundle={bundle} comments={comments} />}
      {(!mobile || landscape) && <UnsentOnFinal bundle={bundle} review={review} comments={comments} />}
      <Banner rid={rid} review={review} bundle={bundle} final={approvedAsFinal} onReopen={reopen} />
      <BrandChips brands={bundle.brands} compact />
      {liveNow && !bundle.freed && <LiveOptions rid={rid} live={liveNow} onChanged={setToggled} />}
      </div>
      {mobile ? (
        <>
          <div className="m-body">
          <main className="m-main">
            {player}
            <div className="m-timeline-slot">
              <MobileTimeline
                rid={rid} previous={bundle.previous?.name ?? null} video={video} videoUrl={videoUrl} fps={fps} duration={duration} timeline={bundle.timeline}
                comments={timelineComments} focusId={focusId} selection={selection} editable={editable}
                audioTracks={audioTracks} volumes={volumes}
                landscape={landscape}
                onSeek={seek} onFocusComment={focusById} onUnmute={onUnmute} brands={bundle.brands}
                onComposeRange={(start, end, entity) => startComposing({ start, end, ...(entity ? { entity } : {}) })}
                animations={animations}
                animationId={draft?.target?.kind === "animation" ? draft.target.id : null}
                onComposeAnimation={commentOnAnimation}
              />
            </div>
          </main>
          <Sheet label="Review panels" tabs={sheetTabs} snap={sheetSnap} onSnap={setSheetSnap} activeTab={sheetTab} onTab={setSheetTab} side={landscape} />
          </div>
          {/* BL-030 r2: the phone composer portals to its own surface; mounted here so no sheet change can unmount it. */}
          {editable && composer}
          {!landscape && !keyboardOpen && <UnsentOnFinal bundle={bundle} review={review} comments={comments} />}
          {!landscape && <ActionBar
            commentOff={bundle.freed ? FREED_LOCKED : undefined}
            onComment={() => (editable ? startComposing() : lockedHint())}
            onSubmit={() => setShowProcess(true)}
            canSubmit={proc.enabled}
            disabledTitle={proc.title}
          />}
        </>
      ) : (
        <>
          <SplitLayout
            mode={mode}
            ratio={layout.ratio}
            onRatio={layout.setRatio}
            onResetRatio={layout.resetRatio}
            drawer={drawer}
            drawerOpen={drawer && drawerOpen}
            onDrawer={setDrawerOpen}
            video={video}
            fps={fps}
            onMode={layout.setMode}
            script={<ScriptPane {...scriptProps} surface="column" />}
            player={player}
            comments={commentsPanel}
            commentCount={comments.length}
          />
          <div className="tl-wrap" hidden={mode === "script"}>
          <Timeline
            rid={rid}
            previous={bundle.previous?.name ?? null}
            timeline={bundle.timeline}
            timelineInfo={review.timeline}
            fps={fps}
            duration={duration}
            comments={hideResolved ? timelineComments.filter((c) => !isResolved(c) || c.id === focusId) : timelineComments}
            time={video.time}
            selection={selection}
            entity={draft?.entity ?? null}
            focusId={focusId}
            waveform={waveform}
            audioTracks={audioTracks}
            volumes={volumes}
            height={tlHeight}
            onHeight={resizeTimeline}
            onSeek={seek}
            onPickEntity={onPickEntity}
            onRange={onRange}
            onFocusComment={focusById}
            onUnmute={onUnmute}
            brands={bundle.brands}
            animations={animations}
            animationId={draft?.target?.kind === "animation" ? draft.target.id : null}
            onPickAnimation={(a) => commentOnAnimation(a.id)}
          />
          </div>
        </>
      )}
      {floatingComposer && composer}
      {showProcess && <ProcessDialog carries={carries} comments={comments} fps={fps} presence={presence} onConfirm={submit} onClose={() => setShowProcess(false)} onSeek={seek} />}
      {showHelp && <HelpOverlay onClose={() => setShowHelp(false)} />}
    </div>
  );
}

function Banner({ rid, review, bundle, final, onReopen }: { rid: string; review: Review; bundle: ReviewBundle; final: boolean; onReopen: () => void }) {
  if (review.state === "submitted" || review.state === "processing") {
    if (bundle.freed) return null; // an old round nobody answers any more: its notice is the one of the removed file
    const n = sentNotice(review.state, final);
    return (
      <div className="banner info" role="status" data-sent={review.state}>
        {review.state === "processing" && <span className="spinner" aria-hidden />}
        <span><strong>{n.title}</strong> {n.text}</span>
        <button className="btn small" onClick={onReopen}>{n.action}</button>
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
  if (review.state === "delivered") {
    return <div className="banner success" role="status"><span><strong>The agent delivered a new version.</strong></span></div>;
  }
  return null;
}
