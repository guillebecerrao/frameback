import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type {
  Script, ScriptAnimation, ScriptDecision, ScriptDirection, ScriptGuideline, ScriptStatus, Timeline,
} from "@core/schema";
import type { VideoController } from "../hooks/useVideo";
import {
  activeSection, activeWord, buildScriptView, estimateRowHeight, resolveScriptDoc, type ScriptRow, type ScriptView, type WordIndex,
} from "../lib/script-view";
import { formatSpan, formatTimecode, frameEndTime } from "../lib/time";
import { HeightIndex, windowRows } from "../lib/virtual";
import type { Comment, ScriptTarget, TimeSpan } from "@core/schema";
import { animKindLabel, knownAnimKind } from "../lib/animations";
import { indexScriptComments, textMarks, wordComments } from "../lib/script-comments";
import { ObjectActions, Proposals, ScriptCommentsProvider, SelectionAffordance, buildApi, useScriptComments, useScriptFocus, type ScriptFocus } from "./ScriptComments";
import { SelectionHandles } from "./SelectionHandles";
import { indexProposals } from "../lib/script-proposals";
import { getHighlightState, splitPieces, subscribeHighlight, textRangeIn, wordRangeIn } from "../lib/script-highlight";
import { useTouchSelection } from "../hooks/useTouchSelection";
import { TimeStore } from "../hooks/useVideo";
import { useScriptVersions, VersionBanner, VersionSelector, type ScriptVersionsState } from "./ScriptVersions";
import { buildTranscriptView, type Speaker, type TranscriptView } from "../lib/transcript-view";
import { SidecarNotice } from "./SidecarNotice";

/** BL-119: the pane shows the written script (sections) or the conversation (turns by speaker). */
export type ScriptMode = "script" | "transcript";
const MODE_KEY = "frameback.scriptMode";
function storedMode(): ScriptMode | null {
  try { const v = localStorage.getItem(MODE_KEY); return v === "script" || v === "transcript" ? v : null; } catch { return null; }
}

/**
 * Script view (BL-037): the script of THIS version of the video, read next to it, with the transcript of the final
 * cut per section and the current word lit while playing. Read-only.
 *
 * Mounted by the layout (BL-036) once per surface: the desktop/tablet column and the phone Sheet "Script" tab.
 */
export interface ScriptPaneProps {
  /** The frozen, resolved script of this review (`bundle.script`); null = none (an auto-script is derived from the timeline). */
  script: Script | null;
  /** Did the script match this video when it was frozen (`bundle.scriptStatus`)? */
  status: ScriptStatus | null;
  /** Freeze warnings (`review.script.warnings`). */
  warnings?: readonly string[];
  /** The frozen timeline (`bundle.timeline`): words for the transcript, cuts/motion for the auto-script. */
  timeline: Timeline | null;
  /** Frames per second of the video, for timecodes. */
  fps: number;
  /** Playback controller: `video.time` is the playhead store, `video.playing` the state. */
  video: VideoController;
  /** Seek the video (frame-snapped). Every click in the script goes through this. */
  onSeek: (t: number) => void;
  /** "column": desktop/tablet pane beside or instead of the video. "sheet": a tab of the phone bottom sheet. */
  surface: "column" | "sheet";
  /** BL-038: the comments of the review (script-anchored ones are badged and underlined here) */
  comments?: readonly Comment[];
  /**
   * BL-042: an older script version or the Original is shown (the pane sets it itself, a parent may also force it);
   * BL-038: no script comment can be started. Nothing may create comments when true.
   */
  readOnly?: boolean;
  /** BL-038: false = review locked (the comment buttons stay and explain why when pressed) */
  editable?: boolean;
  /** BL-038: start a comment on a script object or fragment; `selection` = span of selected transcript words */
  onComment?: (target: ScriptTarget, selection?: TimeSpan | null) => void;
  /** BL-082: an edge of the selection being commented moved (handles) */
  onRetarget?: (target: ScriptTarget, selection?: TimeSpan | null) => void;
  /** BL-038: show a comment in the panel */
  onFocusComment?: (id: string) => void;
  /** BL-038: a comment was picked in the panel: scroll to its object and flash it */
  focus?: ScriptFocus | null;
  /** Review id: enables the version selector (BL-042). Without it the header shows the plain `vN` chip. */
  rid?: string;
  /** BL-041: accept an agent's script change proposal (shown in place); never offered when readOnly */
  onAcceptProposal?: (id: string, revision: number) => void;
  /** BL-041: the review state still allows accepting proposals (before the next version is delivered) */
  canAcceptProposals?: boolean;
}

/** Playhead of nobody: older versions are not synced with the (current) video. */
const FROZEN_TIME = new TimeStore();
FROZEN_TIME.set(-1);
const NO_SEEK = () => {};

/** A manual scroll pauses following for at least this long. */
const FOLLOW_PAUSE_MS = 3000;
/** The current word is kept inside this band of the viewport (fractions of its height). */
const BAND_TOP = 0.12, BAND_BOTTOM = 0.72, BAND_TARGET = 0.3;

export function ScriptPane(props: ScriptPaneProps) {
  const versions = useScriptVersions(props.rid, `${props.script?.scriptId}:${props.script?.version}:${props.script?.original ? 1 : 0}`);
  const old = versions.viewing;
  const frozenVideo = useMemo(() => ({ ...props.video, time: FROZEN_TIME, playing: false }), [props.video]);
  // BL-119: Script or Transcript; without a producer script the conversation is what there is to read
  const [chosen, setChosen] = useState<ScriptMode | null>(storedMode);
  const mode: ScriptMode = chosen ?? (props.script ? "script" : "transcript");
  const setMode = useCallback((m: ScriptMode) => {
    setChosen(m);
    try { localStorage.setItem(MODE_KEY, m); } catch { /* private mode */ }
  }, []);
  // a comment on a script object (not on the transcript) picked in the panel: show the script, where it lives
  const focusKind = props.focus?.target.kind;
  useEffect(() => {
    if (focusKind && focusKind !== "transcript" && mode === "transcript") setChosen("script");
  }, [props.focus, focusKind, mode]);
  const notice = props.rid && !old ? <SidecarNotice rid={props.rid} /> : null;
  if (versions.pending) {
    return (
      <div className={`script-pane ${props.surface}`} role="region" aria-label="Script">
        <VersionBanner state={versions} />
      </div>
    );
  }
  if (old) {
    return (
      <ScriptDoc
        {...props} key={`${old.info.id}:${mode}`} script={old.script} timeline={old.timeline} status={old.status} warnings={old.warnings}
        video={frozenVideo} onSeek={NO_SEEK} readOnly versions={versions} mode={mode} setMode={setMode} notice={null}
      />
    );
  }
  return <ScriptDoc {...props} key={`current:${mode}`} versions={versions} mode={mode} setMode={setMode} notice={notice} />;
}

type DocProps = ScriptPaneProps & { versions: ScriptVersionsState; mode: ScriptMode; setMode: (m: ScriptMode) => void; notice: ReactNode };

function ScriptDoc(props: DocProps) {
  const { script, timeline, surface, mode, notice } = props;
  const view = useMemo(() => {
    const doc = resolveScriptDoc(script, timeline);
    if (!doc) return null;
    return mode === "transcript" ? buildTranscriptView(doc.script, timeline, doc.auto) : buildScriptView(doc.script, timeline, doc.auto);
  }, [script, timeline, mode]);
  if (!view) {
    return (
      <div className={`script-pane ${surface}`} role="region" aria-label="Script">
        {notice}
        <div className="sp-empty" data-empty="no-script">
          <p className="sp-empty-title">No script for this video yet</p>
          <p>
            The editing agent can deliver one as <code>&lt;video&gt;.script.json</code> next to the video
            (docs/PROTOCOL.md §8). Without it, Frameback builds a script from the timeline’s cuts and words, but this
            video has no timeline either.
          </p>
        </div>
      </div>
    );
  }
  return <ScriptCommentsHost {...props} view={view} />;
}

/** Provides the comments index to the rows; the reader itself does not know about comments except through it. */
function ScriptCommentsHost(props: DocProps & { view: ScriptView }) {
  const { comments, editable = true, readOnly = false, onComment, onRetarget, onFocusComment, view, onAcceptProposal, canAcceptProposals = false } = props;
  const index = useMemo(() => indexScriptComments(comments ?? []), [comments]);
  // BL-041: proposals belong to the script under review; an older version (readOnly) shows none
  const proposals = useMemo(
    () => (readOnly || view.auto ? new Map<string, Comment[]>() : indexProposals(comments ?? [], view.script)),
    [comments, readOnly, view],
  );
  const api = useMemo(
    () => (onComment ? buildApi({
      index, editable, readOnly, onComment, onRetarget, onFocusComment: onFocusComment ?? (() => {}), view,
      proposals, canAcceptProposals: canAcceptProposals && !readOnly, onAcceptProposal: readOnly ? undefined : onAcceptProposal,
    }) : null),
    [index, editable, readOnly, onComment, onRetarget, onFocusComment, view, proposals, canAcceptProposals, onAcceptProposal],
  );
  return <ScriptCommentsProvider value={api}><ScriptReader {...props} /></ScriptCommentsProvider>;
}

// --------------------------------------------------------------------------- reader ----

interface Live {
  gi: number;
  /** BL-119: the playing turn (Transcript view) and its rows on screen */
  turn: number;
  turnEls: HTMLElement[];
  sid: string | null;
  wordEl: HTMLElement | null;
  secEl: HTMLElement | null;
  lastT: number;
  lastManual: number;
  rendered: number;
  queried: number;
}

function prefersReducedMotion(): boolean {
  try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; }
}

function ScriptReader({ view, timeline, status, warnings, fps, video, onSeek, surface, focus, versions, readOnly, mode, setMode, notice }: DocProps & { view: ScriptView }) {
  const tview = mode === "transcript" ? (view as TranscriptView) : null;
  const { rows, words } = view;
  const scroller = useRef<HTMLDivElement>(null);
  const width = useRef(480);
  const heights = useMemo(() => new HeightIndex(rows.length, (i) => estimateRowHeight(rows[i], width.current, words)), [rows, words]);
  const [win, setWin] = useState(() => windowRows(heights, 0, 900));
  const [, setTick] = useState(0);
  const [follow, setFollow] = useState(true);
  const [paused, setPaused] = useState(false);
  const live = useRef<Live>({ gi: -2, turn: -2, turnEls: [], sid: null, wordEl: null, secEl: null, lastT: -1, lastManual: 0, rendered: 0, queried: -1 });
  const pendingAnchor = useRef<{ idx: number; within: number } | null>(null);
  const flags = useRef({ follow, paused, playing: video.playing });
  flags.current = { follow, paused, playing: video.playing };

  // ---- window
  const recompute = useCallback(() => {
    const sc = scroller.current;
    if (!sc || sc.clientHeight === 0) return;
    const w = windowRows(heights, sc.scrollTop, sc.clientHeight);
    setWin((p) => (p.first === w.first && p.last === w.last ? p : w));
  }, [heights]);
  const scrollRaf = useRef(0);
  const onScroll = () => {
    if (!scrollRaf.current) scrollRaf.current = requestAnimationFrame(() => { scrollRaf.current = 0; recompute(); });
  };
  useEffect(() => () => cancelAnimationFrame(scrollRaf.current), []);

  // ---- measuring: rows report their real height; rows above the viewport keep the content still when they change
  const rowObserver = useMemo(() => {
    if (typeof ResizeObserver === "undefined") return null;
    const ro: ResizeObserver = new ResizeObserver((entries) => {
      const sc = scroller.current;
      if (!sc) return;
      const anchor = heights.indexAt(sc.scrollTop);
      let delta = 0, changed = false;
      for (const e of entries) {
        const el = e.target as HTMLElement;
        if (!el.isConnected) { ro.unobserve(el); continue; }
        const h = e.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height;
        if (h <= 0) continue; // hidden (sheet tab not shown)
        const i = Number(el.dataset.row);
        const d = heights.set(i, h);
        if (d) { changed = true; if (i < anchor) delta += d; }
      }
      if (delta) sc.scrollTop += delta;
      if (changed) { setTick((n) => n + 1); recompute(); }
    });
    return ro;
  }, [heights, recompute]);
  useEffect(() => () => rowObserver?.disconnect(), [rowObserver]);

  // the pane itself: width changes re-estimate unmeasured rows (keeping the top row still), height changes re-window
  useEffect(() => {
    const sc = scroller.current;
    if (!sc || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const w = sc.clientWidth;
      if (w > 0 && Math.abs(w - width.current) > 1) {
        const idx = heights.indexAt(sc.scrollTop);
        pendingAnchor.current = { idx, within: sc.scrollTop - heights.offsetOf(idx) };
        width.current = w;
        heights.reestimate((i) => estimateRowHeight(rows[i], w, words));
        setTick((n) => n + 1);
      }
      recompute();
    });
    ro.observe(sc);
    return () => ro.disconnect();
  }, [heights, rows, words, recompute]);

  // ---- current word / section, following the playhead
  const scrollToY = useCallback((y: number) => {
    const sc = scroller.current;
    if (!sc) return;
    const top = Math.max(0, Math.min(y, sc.scrollHeight - sc.clientHeight));
    const far = Math.abs(top - sc.scrollTop) > sc.clientHeight * 2;
    sc.scrollTo({ top, behavior: far || prefersReducedMotion() ? "auto" : "smooth" });
  }, []);

  /** Bring the current word (else the current section header) into the reading band. */
  const reveal = useCallback((force: boolean) => {
    const sc = scroller.current;
    const L = live.current;
    if (!sc || sc.clientHeight === 0) return;
    const row = L.gi >= 0 ? words.row[L.gi] : L.sid ? view.sectionRow.get(L.sid) ?? -1 : -1;
    if (row < 0) return;
    const h = sc.clientHeight;
    const el = L.gi >= 0 ? L.wordEl : sc.querySelector<HTMLElement>(`[data-row="${row}"]`);
    if (el?.isConnected) {
      const box = sc.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const top = r.top - box.top;
      if (!force && top >= h * BAND_TOP && r.bottom - box.top <= h * BAND_BOTTOM) return;
      scrollToY(sc.scrollTop + top - h * BAND_TARGET);
    } else {
      scrollToY(heights.offsetOf(row) - h * BAND_TARGET);
    }
  }, [words, view, heights, scrollToY]);

  const highlight = useCallback((t: number, forceQuery: boolean) => {
    const sc = scroller.current;
    if (!sc) return;
    const L = live.current;
    // A word that starts inside the frame on screen is already the current one. `t` may be the frame's center (a seek
    // and the `seeked` event) or its start (requestVideoFrameCallback's mediaTime), whichever wrote the store last:
    // compare against the END of that frame so both give the same word (BL-040: the flaky "clicked word" highlight).
    const tf = frameEndTime(t, fps);
    const gi = activeWord(words, tf);
    const sid = activeSection(view, tf);
    const requery = forceQuery || L.queried !== L.rendered;
    const wordChanged = gi !== L.gi;
    const secChanged = sid !== L.sid;
    if (wordChanged || requery) {
      const el = gi >= 0 ? sc.querySelector<HTMLElement>(`[data-w="${gi}"]`) : null;
      if (el !== L.wordEl) { L.wordEl?.classList.remove("is-now"); el?.classList.add("is-now"); L.wordEl = el; }
      L.gi = gi;
      // BL-119: the turn being spoken (its rows on screen) is highlighted; it holds through pauses like the word
      if (tview) {
        const turn = gi >= 0 ? tview.turnOf[gi] : -1;
        if (turn !== L.turn || requery) {
          L.turnEls.forEach((x) => x.classList.remove("is-turn"));
          L.turnEls = turn >= 0 ? [...sc.querySelectorAll<HTMLElement>(`[data-turn="${turn}"]`)] : [];
          L.turnEls.forEach((x) => x.classList.add("is-turn"));
          L.turn = turn;
        }
      }
    }
    if (secChanged || requery) {
      const el = sid ? sc.querySelector<HTMLElement>(`article[data-section-id="${CSS.escape(sid)}"]`) : null;
      if (el !== L.secEl) { L.secEl?.classList.remove("is-active"); el?.classList.add("is-active"); L.secEl = el; }
      L.sid = sid;
    }
    L.queried = L.rendered;
    const jumped = Math.abs(t - L.lastT) > 1;
    L.lastT = t;
    const f = flags.current;
    if (f.follow && !f.paused && (wordChanged || secChanged) && (f.playing || jumped)) reveal(false);
  }, [words, view, tview, reveal, fps]);

  useEffect(() => {
    let raf = 0;
    const run = () => { raf = 0; highlight(video.time.get(), false); };
    const unsub = video.time.subscribe(() => { if (!raf) raf = requestAnimationFrame(run); });
    live.current.lastT = -10; // the first pass counts as a jump: opening the pane mid-video lands on the playhead
    live.current.gi = -2;
    run();
    return () => { unsub(); cancelAnimationFrame(raf); };
  }, [video.time, highlight]);

  // after every render: observe new rows, restore the anchor after a re-estimate, re-apply the highlight
  useLayoutEffect(() => {
    const sc = scroller.current;
    if (!sc) return;
    if (rowObserver) sc.querySelectorAll<HTMLElement>("[data-row]").forEach((el) => rowObserver.observe(el));
    const a = pendingAnchor.current;
    if (a) { pendingAnchor.current = null; sc.scrollTop = heights.offsetOf(a.idx) + a.within; }
    live.current.rendered++;
    highlight(video.time.get(), true);
  });

  // ---- manual scrolling pauses following; it resumes 3 s later if the playhead is still on screen
  const markManual = () => {
    live.current.lastManual = performance.now();
    if (flags.current.follow && !flags.current.paused) setPaused(true);
  };
  useEffect(() => {
    if (!paused) return;
    const id = setInterval(() => {
      const sc = scroller.current;
      const el = live.current.wordEl ?? live.current.secEl;
      if (!sc || performance.now() - live.current.lastManual < FOLLOW_PAUSE_MS || !el?.isConnected) return;
      const box = sc.getBoundingClientRect(), r = el.getBoundingClientRect();
      if (r.bottom > box.top && r.top < box.bottom) setPaused(false);
    }, 500);
    return () => clearInterval(id);
  }, [paused]);

  const backToPlayhead = () => { setPaused(false); setFollow(true); reveal(true); };
  const toggleFollow = useCallback(() => {
    const on = !flags.current.follow;
    setFollow(on);
    setPaused(false);
    if (on) requestAnimationFrame(() => reveal(true));
  }, [reveal]);

  // BL-038: a comment picked in the panel brings its object into view (and holds the follow so the seek that comes
  // with it does not scroll the pane away again)
  const hold = useCallback(() => {
    live.current.lastManual = performance.now();
    flags.current.paused = true;
    if (flags.current.follow) setPaused(true);
  }, []);
  useScriptFocus({ focus, view, scroller, heights, scrollToY, hold });

  // F toggles following (same guards as the app's shortcuts)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "f" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement;
      if (t.matches?.("input, textarea, select, [contenteditable='true']") || document.querySelector('[aria-modal="true"]')) return;
      if (!scroller.current?.clientHeight) return; // hidden tab
      e.preventDefault();
      toggleFollow();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleFollow]);

  // ---- clicks: words, section titles, timecodes and animations seek (delegated: no handler per word)
  const seekTo = (t: number) => { setPaused(false); onSeek(t); };
  const ctx = useScriptComments();
  const touch = useTouchSelection({ scroller, view, enabled: !!ctx && !ctx.readOnly });
  const onClick = (e: React.MouseEvent) => {
    if (touch.consumeClick()) return; // the click that follows a long-press selection is not a seek
    if (window.getSelection()?.toString()) return; // selecting text, not seeking (BL-038 comments on selections)
    const el = e.target as HTMLElement;
    const w = el.closest<HTMLElement>("[data-w]");
    if (w) {
      const sid = w.closest<HTMLElement>('[data-target-kind="transcript"]')?.dataset.targetId ?? null;
      if (touch.tap(Number(w.dataset.w), sid)) return; // a touch selection is open: the tap moves its end
      return seekTo(words.start[Number(w.dataset.w)]);
    }
    touch.drop();
    const s = el.closest<HTMLElement>("[data-seek]");
    if (s && !(s as HTMLButtonElement).disabled && s.dataset.seek) seekTo(Number(s.dataset.seek));
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const el = e.target as HTMLElement;
    if (e.key === "Enter" && el.dataset.paraStart) { e.preventDefault(); seekTo(Number(el.dataset.paraStart)); return; }
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(e.key)) markManual();
  };

  // ---- render the window, grouped per section (<article> + <h2>)
  function renderRow(row: ScriptRow, idx: number): ReactNode {
    switch (row.kind) {
      case "head": return <HeadRow key={row.key} idx={idx} row={row} view={view} status={status} warnings={warnings} fps={fps} />;
      case "section": return <SectionRow key={row.key} idx={idx} row={row} fps={fps} />;
      case "para": return row.turn !== undefined && tview
        ? <TurnPara key={row.key} idx={idx} row={row} words={words} speakers={tview.speakers} />
        : <Para key={row.key} idx={idx} row={row} words={words} />;
      case "anim": return <div key={row.key} className="sp-row sp-anim-row" data-row={idx}><AnimChip anim={row.anim} fps={fps} /></div>;
      case "range": return (
        <div key={row.key} className="sp-row sp-range" data-row={idx}>
          <button className="sp-tc" data-seek={row.range.start} title="Seek to this part">Continues at {formatSpan(row.range.start, row.range.end, fps)}</button>
        </div>
      );
      case "note": return <p key={row.key} className="sp-row sp-note" data-row={idx}>{row.text}</p>;
    }
  }

  // the window can be stale for a render (rows replaced, e.g. no transcript): never index outside the rows
  const first = Math.max(0, Math.min(win.first, rows.length - 1));
  const last = Math.min(win.last, rows.length - 1);
  const top = heights.offsetOf(first);
  const bottom = Math.max(0, heights.total() - heights.offsetOf(last + 1));
  const groups: ReactNode[] = [];
  let i = first;
  while (i <= last) {
    const row = rows[i];
    if (!row) break;
    if (row.kind === "head") {
      groups.push(<header key="head" className="sp-group">{renderRow(row, i)}</header>);
      i++;
      continue;
    }
    const sid = row.kind === "section" ? row.section.id : row.sectionId!;
    const children: ReactNode[] = [];
    let j = i;
    for (; j <= last; j++) {
      const r = rows[j];
      const rs = r.kind === "head" ? null : r.kind === "section" ? r.section.id : r.sectionId;
      if (rs !== sid) break;
      children.push(renderRow(r, j));
    }
    const sec = rows[view.sectionRow.get(sid)!];
    const s = sec?.kind === "section" ? sec.section : null;
    groups.push(
      <article key={`g:${sid}`} className={`sp-section${s?.omitted ? " omitted" : ""}`} data-section-id={sid} aria-label={s?.title}>
        {children}
      </article>,
    );
    i = j;
  }

  const stale = status === "stale";
  return (
    <div className={`script-pane ${surface}`} role="region" aria-label={`Script: ${view.script.title}`}>
      <div className="sp-bar">
        <span className="sp-modes" role="group" aria-label="Show">
          <button type="button" className={`sp-mode${mode === "script" ? " on" : ""}`} aria-pressed={mode === "script"} data-script-mode="script" onClick={() => setMode("script")}>Script</button>
          <button type="button" className={`sp-mode${mode === "transcript" ? " on" : ""}`} aria-pressed={mode === "transcript"} data-script-mode="transcript" onClick={() => setMode("transcript")}>Transcript</button>
        </span>
        {mode === "script" && <span className={`sp-source${view.auto ? " auto" : ""}`}>{sourceLabel(view)}</span>}
        {!view.auto && mode === "script" && <VersionSelector state={versions} currentLabel={`v${versions.versions.find((v) => v.isCurrent)?.version ?? view.script.version}`} currentVersion={view.script.version} />}
        <span className="grow" />
        {!(readOnly && versions.viewing) && <button className={`btn small sp-follow${follow ? " on" : ""}`} aria-pressed={follow} onClick={toggleFollow} title="Follow the playhead (F)">
          {follow && paused ? "Follow · paused" : "Follow"}
        </button>}
      </div>
      <VersionBanner state={versions} />
      {notice}
      {!view.hasTranscript && mode === "script" && (
        <div className="sp-banner info" role="status" data-no-words>
          <strong>No transcript.</strong> This video’s timeline has no words, so only the written script is shown.
        </div>
      )}
      {stale && (
        <div className="sp-banner warn" role="status">
          <strong>This script may not match this video.</strong> It was written for a different render, so its times and words can be off.
        </div>
      )}
      {view.auto && mode === "script" && (
        <div className="sp-banner info" role="note">
          <strong>Auto-generated</strong> from the timeline: the editing agent did not deliver a script for this video.
        </div>
      )}
      <div
        ref={scroller}
        className="sp-scroller"
        onScroll={onScroll}
        onWheel={markManual}
        onTouchMove={markManual}
        onPointerDown={(e) => { if (e.target === e.currentTarget) markManual(); /* scrollbar drag */ }}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        {tview && !tview.hasTranscript ? (
          <div className="sp-empty" data-empty="no-words">
            <p className="sp-empty-title">No transcript for this video</p>
            <p>
              {!timeline
                ? "This review has no timeline, so there are no words to show."
                : "The timeline of this video has no words (no word timings), so there is no conversation to show."}{" "}
              The editing agent can add a <code>words</code> track to <code>&lt;video&gt;.timeline.json</code> (docs/PROTOCOL.md §6).
            </p>
          </div>
        ) : (
          <>
            <div style={{ height: top }} aria-hidden />
            {groups}
            <div style={{ height: bottom }} aria-hidden />
          </>
        )}
      </div>
      <SelectionAffordance scroller={scroller} view={view} />
      <SelectionHandles scroller={scroller} view={view} />
      {follow && paused && (
        <button className="btn small primary sp-back" onClick={backToPlayhead}>Back to playhead</button>
      )}
    </div>
  );
}

function sourceLabel(view: ScriptView): string {
  if (view.auto) return "Auto-generated";
  return view.script.source === "inferred" ? "Inferred" : "Prewritten";
}

// ---------------------------------------------------------------------------- rows ----
// Objects carry `data-target-kind` / `data-target-id` (the Anchor.target of SPEC §4): hooks for commenting from the
// script (BL-038) and showing proposals in place (BL-041). ScriptView.targets maps the same keys to rows.

const kindLabel = animKindLabel;
const knownKind = knownAnimKind;

function AnimChip({ anim, fps }: { anim: ScriptAnimation; fps: number }) {
  const n = useScriptComments()?.index.byKey.get(`animation:${anim.id}`)?.length ?? 0;
  return (
    <span className={`sp-obj${n ? " has-comments" : ""}`}>
      <button className={`sp-anim k-${knownKind(anim.kind)}`} data-seek={anim.start} data-target-kind="animation" data-target-id={anim.id}>
        <span className="sp-anim-kind">{kindLabel(anim.kind)}</span>
        <span className="sp-anim-label">{anim.label}</span>
        {anim.text && <span className="sp-anim-text">{anim.text}</span>}
        <span className="sp-anim-tc">{formatSpan(anim.start, anim.end, fps)}</span>
      </button>
      <ObjectActions kind="animation" id={anim.id} noun="animation" />
      <Proposals k={`animation:${anim.id}`} />
    </span>
  );
}

/** A guideline / decision / direction line: the target hooks plus its badge and Comment button. */
function ItemLi({ kind, id, noun, className, children }: { kind: "guideline" | "decision" | "direction"; id: string; noun: string; className?: string; children: ReactNode }) {
  const n = useScriptComments()?.index.byKey.get(`${kind}:${id}`)?.length ?? 0;
  return (
    <li className={`${className ?? ""}${n ? " has-comments" : ""}`.trim() || undefined} data-target-kind={kind} data-target-id={id}>
      {children}
      <ObjectActions kind={kind} id={id} noun={noun} />
      <Proposals k={`${kind}:${id}`} />
    </li>
  );
}

function Guidelines({ items }: { items: ScriptGuideline[] }) {
  if (!items.length) return null;
  return (
    <ul className="sp-items sp-guidelines" aria-label="Guidelines">
      {items.map((g) => (
        <ItemLi key={g.id} kind="guideline" id={g.id} noun="guideline"><span className="sp-item-tag">Guideline</span>{g.text}</ItemLi>
      ))}
    </ul>
  );
}

function Decisions({ items }: { items: ScriptDecision[] }) {
  if (!items.length) return null;
  return (
    <ul className="sp-items sp-decisions" aria-label="Decisions">
      {items.map((d) => (
        <ItemLi key={d.id} kind="decision" id={d.id} noun="decision" className={`dec-${d.status}`}>
          <span className={`sp-chip dec dec-${d.status}`}>{d.status}</span>
          <span className="sp-dec-text">{d.text}</span>
          {(d.origin || d.since != null) && (
            <span className="sp-dec-meta" data-origin-comment={d.origin?.comment} data-origin-review={d.origin?.review}>
              {d.origin ? `from ${d.origin.comment} · ${d.origin.review}` : ""}{d.origin && d.since != null ? " · " : ""}{d.since != null ? `since v${d.since}` : ""}
            </span>
          )}
        </ItemLi>
      ))}
    </ul>
  );
}

function Directions({ items }: { items: ScriptDirection[] }) {
  if (!items.length) return null;
  return (
    <details className="sp-fold sp-directions">
      <summary>Directions <span className="muted">({items.length})</span></summary>
      <ul className="sp-items">
        {items.map((r) => (
          <ItemLi key={r.id} kind="direction" id={r.id} noun="direction">
            <span className="sp-item-tag">{r.kind === "recording" ? "Recording" : "Editing"}</span>{r.text}
          </ItemLi>
        ))}
      </ul>
    </details>
  );
}

const HeadRow = memo(function HeadRow({ idx, row, view, status, warnings, fps }: {
  idx: number; row: Extract<ScriptRow, { kind: "head" }>; view: ScriptView; status: ScriptStatus | null; warnings?: readonly string[]; fps: number;
}) {
  const s = view.script;
  return (
    <div className="sp-row sp-head" data-row={idx}>
      <p className="sp-title">{s.title}</p>
      {s.summary && <p className="sp-summary">{s.summary}</p>}
      {status === "unverified" && <p className="sp-note-inline">Frameback could not verify that this script belongs to this exact render.</p>}
      {warnings && warnings.length > 0 && (
        <details className="sp-fold sp-warnings">
          <summary>{warnings.length} script warning{warnings.length === 1 ? "" : "s"}</summary>
          <ul className="sp-items">{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
        </details>
      )}
      <Guidelines items={row.guidelines} />
      <Decisions items={row.decisions} />
      <Directions items={row.directions} />
      {row.animations.length > 0 && (
        <div className="sp-anims">{row.animations.map((a) => <AnimChip key={a.id} anim={a} fps={fps} />)}</div>
      )}
    </div>
  );
});

const SectionRow = memo(function SectionRow({ idx, row, fps }: { idx: number; row: Extract<ScriptRow, { kind: "section" }>; fps: number }) {
  const s = row.section;
  const ranges = row.placed ? s.ranges! : [];
  return (
    <div className="sp-row sp-sec" data-row={idx} data-target-kind="section" data-target-id={s.id}>
      <div className="sp-sec-top">
      <h2 id={`sp-h-${s.id}`} className="sp-sec-h">
        <button className="sp-sec-title" data-seek={ranges[0]?.start} disabled={!row.placed} title={row.placed ? "Seek to this section" : undefined}>
          <span className="sp-sec-n" aria-hidden>{row.ordinal + 1}</span>{s.title}
        </button>
      </h2>
      <ObjectActions kind="section" id={s.id} noun="section" />
      </div>
      <Proposals k={`text:${s.id}:title`} />
      <Proposals k={`section:${s.id}`} />
      <div className="sp-sec-meta">
        {s.omitted ? <span className="sp-chip">Not in this cut</span>
          : !row.placed ? <span className="sp-chip">Not placed in the video</span>
          : ranges.map((r, i) => <button key={i} className="sp-tc" data-seek={r.start}>{formatTimecode(r.start, fps)}–{formatTimecode(r.end, fps)}</button>)}
      </div>
      {s.purpose && <p className="sp-purpose" data-target-kind="text" data-target-id={s.id} data-target-field="purpose"><MarkedText text={s.purpose} sectionId={s.id} field="purpose" /></p>}
      <Proposals k={`text:${s.id}:purpose`} />
      <Guidelines items={row.guidelines} />
      <Decisions items={row.decisions} />
      <Directions items={row.directions} />
      {s.text && (
        <details className="sp-fold sp-text" open={row.words === 0 || undefined}>
          <summary>Written script</summary>
          <p className="sp-written" data-target-kind="text" data-target-id={s.id} data-target-field="text"><MarkedText text={s.text} sectionId={s.id} field="text" /></p>
        </details>
      )}
      <Proposals k={`text:${s.id}:text`} />
    </div>
  );
});

const Para = memo(function Para({ idx, row, words }: { idx: number; row: Extract<ScriptRow, { kind: "para" }>; words: WordIndex }) {
  return <ParaWords row={row} words={words} idx={idx} />;
});

/** The words of a transcript paragraph; with `idx` the paragraph is itself a row of the reader (script view). */
function ParaWords({ idx, row, words }: { idx?: number; row: Extract<ScriptRow, { kind: "para" }>; words: WordIndex }) {
  const spans: ReactNode[] = [];
  const marked = wordComments(useScriptComments()?.index.byKey.get(`transcript:${row.sectionId}`), words, row.w0, row.w1);
  // Frameback's own highlight of the words being commented (not the native selection)
  const selKey = useSyncExternalStore(subscribeHighlight, () => wordRangeIn(getHighlightState().highlight, row.sectionId, row.w0, row.w1)?.join("-") ?? "", () => "");
  const sel = selKey ? selKey.split("-").map(Number) : null;
  for (let gi = row.w0; gi < row.w1; gi++) {
    const ids = marked?.get(gi);
    const on = !!sel && gi >= sel[0] && gi <= sel[1];
    const cls = `${ids ? "cm" : ""}${on ? `${ids ? " " : ""}fb-sel${gi === sel![0] ? " fb-sel-first" : ""}${gi === sel![1] ? " fb-sel-last" : ""}` : ""}`;
    spans.push(<span key={gi} data-w={gi} {...(cls ? { className: cls } : {})} {...(ids ? { "data-cids": ids.join(" ") } : {})}>{words.text[gi]}</span>, " ");
  }
  return (
    <p
      className={idx !== undefined ? "sp-row sp-para" : "sp-para"} {...(idx !== undefined ? { "data-row": idx } : {})}
      data-para-start={row.start} data-target-kind="transcript" data-target-id={row.sectionId} tabIndex={0}
    >
      {spans}
    </p>
  );
}

/**
 * BL-119: one paragraph of the Transcript view. The first paragraph of a turn shows "Name:" (a button: seeks to the start
 * of the turn); every paragraph of the turn carries the speaker's colour as a stripe and `data-turn` (the playing turn is
 * highlighted by the reader). The words are the same `data-w` spans as in the script view, inside the same
 * `data-target-kind="transcript"` paragraph, so selecting and commenting work unchanged.
 */
const TurnPara = memo(function TurnPara({ idx, row, words, speakers }: { idx: number; row: Extract<ScriptRow, { kind: "para" }>; words: WordIndex; speakers: Speaker[] }) {
  const spk = row.speaker != null ? speakers.find((x) => x.key === row.speaker) : undefined;
  const style = spk ? ({ "--spk": spk.color } as React.CSSProperties) : undefined;
  return (
    <div className={`sp-row sp-turn${row.turnHead ? " head" : ""}${spk ? "" : " anon"}`} data-row={idx} data-turn={row.turn} data-speaker={row.speaker ?? undefined} style={style}>
      {row.turnHead && spk && (
        <button type="button" className="sp-spk" data-seek={row.start} title="Seek to this turn">{spk.label}:</button>
      )}
      <ParaWords row={row} words={words} />
    </div>
  );
});

/** A text field with its commented fragments underlined (`data-cids` = the comments on that stretch). */
function MarkedText({ text, sectionId, field }: { text: string; sectionId: string; field: string }) {
  const marks = textMarks(text, useScriptComments()?.index.byKey.get(`text:${sectionId}`), field);
  const selKey = useSyncExternalStore(subscribeHighlight, () => (getHighlightState().phase !== "live" ? textRangeIn(getHighlightState().highlight, sectionId, field) : null)?.join("-") ?? "", () => "");
  const sel = selKey ? (selKey.split("-").map(Number) as [number, number]) : null;
  if (!marks.length && !sel) return <>{text}</>;
  return (
    <>
      {splitPieces(text, marks, sel).map((p, i) => {
        const t = text.slice(p.start, p.end);
        if (!p.ids && !p.sel) return t;
        return <mark key={i} className={`${p.ids ? "cm" : ""}${p.sel ? `${p.ids ? " " : ""}fb-sel` : ""}`} {...(p.ids ? { "data-cids": p.ids.join(" ") } : {})}>{t}</mark>;
      })}
    </>
  );
}
