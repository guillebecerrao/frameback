import {
  useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import type { LiveTrackView, Waveform } from "@core/api";
import type { Comment, EntityRef, ScriptAnimation, Timeline, TimelineItem } from "@core/schema";
import { api } from "../api/client";
import { useTime, type VideoController } from "../hooks/useVideo";
import { timelineOpenFor } from "../lib/layout";
import { entityRef } from "../lib/anchor";
import { isResolved, spanOf } from "../lib/comments";
import {
  availableTracks, clampPps, defaultPps, defaultTrack, dragTime, filmSlots, HOLD_RATE, isDoubleTap, itemAt,
  itemsTrackFor, LONG_PRESS_MS, moveHandle, pinchPps, rangeEnd, rangeFromItem, rangeReady, SKIP_SECONDS, TAP_SLOP_PX,
  tapSide, thumbFrame, timeToX, TRACK_LABEL, trackById, viewportFraction, visibleSpan, xToTime, type RangeDraft, type TrackChoice,
} from "../lib/mobileTimeline";
import { animationCommentCounts, animationsAt, animEnd, layoutAnimRows, animTitle, knownAnimKind, readAnimRow, saveAnimRow } from "../lib/animations";
import { AnimKindIcon, ChevronIcon } from "./icons";
import { ThumbCache } from "../lib/thumbs";
import { PhoneAudioRows, phoneAudioHeight } from "./AudioTrackLanes";
import { useFolds, type Folds } from "../hooks/useFolds";
import type { Volumes } from "../hooks/useVolumes";
import { PhoneMulticamLanes, useMulticam, type OnUnmute } from "./MulticamLanes";
import type { ProjectBrands } from "@core/brands";
import { PhoneReelsLane, ReelMarks, useReelUsage } from "./ReelsLane";
import { ChangeMarks, NextChange, useChanges } from "./ChangesLane";
import type { RoundChangesView } from "@core/changes";
import type { ReelUse } from "@core/api";
import { formatClock, formatTimecode } from "../lib/time";
import { indexTrack, itemEnd, mergeRuns, tickStep, visibleItems } from "../lib/virtual";

// Strip rows, top to bottom (px).
const BASE_TICK_H = 18;
const BASE_CM_H = 14;
const BASE_FILM_H = 52;
const BASE_LANE_H = 34;
/** Landscape (BL-028 r3): the whole expanded timeline has to fit a ~35 % strip, so every row is thinner. */
const LS = { TICK_H: 14, CM_H: 10, FILM_H: 28, LANE_H: 24, ANIM_H: 18 };
/** Animations row (BL-079): a thin row under the filmstrip / optional track. */
const BASE_ANIM_H = 30;
/** BL-091: overlapping animations stack in sub-rows (same packing as the comments lane): row pitch / padding / cap per orientation. */
const ANIM_SUB = { portrait: { pitch: 24, pad: 6, cap: 3 }, landscape: { pitch: 16, pad: 2, cap: 2 } };
const DRAG_SLOP_PX = 6;
const DENSE_ITEMS = 60;
/** BL-174: strip for the speakers' marks below the audio track rows */
const SPEAKER_MARKS_H = 12;
const TRACK_KEY = "frameback.mobileTrack";
const OPEN_KEY = "frameback.mobileTimelineOpen";

interface Props {
  rid: string;
  /** BL-168: the previous version's name (owner and local only); null = no "what changed" */
  previous?: string | null;
  video: VideoController;
  videoUrl: string;
  fps: number;
  duration: number;
  timeline: Timeline | null;
  comments: Comment[];
  focusId: string | null;
  /** range being commented on (shown as a band on the strip) */
  selection: { start: number; end: number | null } | null;
  editable: boolean;
  /** phone held sideways: starts collapsed on every rotation, thinner rows */
  landscape?: boolean;
  onSeek: (t: number) => void;
  onFocusComment: (id: string) => void;
  /** BL-174: the audio tracks of a live version; when there are any, the Audio choice shows one row each */
  audioTracks?: LiveTrackView[];
  /** BL-176: the owner's volume of each of them */
  volumes: Volumes;
  /** BL-163: the owner asks not to mute a speaker (absent = muted stretches only shown) */
  onUnmute?: OnUnmute;
  /** BL-165: the project's brands */
  brands?: ProjectBrands | null;
  /** open the composer anchored to a range; `entity` is set when the bounds come from a highlighted cut/caption */
  onComposeRange: (start: number, end: number, entity: EntityRef | null) => void;
  /** BL-079: the script's animations, in time order; empty = no Animations row */
  animations?: ScriptAnimation[];
  /** the animation being commented on (its composer is open) */
  animationId?: string | null;
  /** comment on a whole animation (time range + target) */
  onComposeAnimation?: (id: string) => void;
}

interface Highlight { trackId: string; item: TimelineItem }

const readTrack = (format: string): TrackChoice | null => {
  try { return (localStorage.getItem(`${TRACK_KEY}.${format}`) as TrackChoice | null) ?? null; } catch { return null; }
};
const saveTrack = (format: string, c: TrackChoice) => {
  try { localStorage.setItem(`${TRACK_KEY}.${format}`, c); } catch { /* storage unavailable */ }
};

/**
 * The phone timeline: a mini-map of the whole video, a filmstrip that slides under a fixed centered playhead
 * (drag to move time, pinch to zoom), an optional single track and a Range control. No gesture edits anything.
 */
export function MobileTimeline(p: Props) {
  const { video, duration, fps, timeline } = p;
  const rootRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(360);
  const [userPps, setUserPps] = useState<number | null>(null);
  const [highlight, setHighlight] = useState<Highlight | null>(null);
  const [range, setRange] = useState<RangeDraft | null>(null);
  /** a block of the Animations row picked by tap (the Range button then comments on it) */
  const [animSel, setAnimSel] = useState<string | null>(null);
  const [animOn, setAnimOn] = useState(readAnimRow);
  /** time of the tap that picked an animation: the picker lists everything present at that moment */
  const [animPickT, setAnimPickT] = useState<number | null>(null);
  const animations = p.animations ?? [];
  const hasAnim = animations.length > 0;
  const format = video.size.h > video.size.w ? "reel" : "wide";
  const options = useMemo(() => availableTracks(timeline), [timeline]);
  const [choice, setChoice] = useState<TrackChoice>(() => {
    const saved = readTrack(format);
    return saved && availableTracks(timeline).includes(saved) ? saved : defaultTrack(timeline);
  });
  const [wave, setWave] = useState<Waveform | null>(null);
  // Compact by default (mini-map only) so the video keeps most of the screen; the choice is remembered per browser.
  // Landscape (BL-028 r3): never carries the expanded state over from portrait; it starts collapsed on every rotation.
  const landscape = !!p.landscape;
  const storedOpen = () => { try { return localStorage.getItem(OPEN_KEY) === "1"; } catch { return false; } };
  const [open, setOpen] = useState(() => timelineOpenFor(landscape, storedOpen()));
  useEffect(() => { setOpen(timelineOpenFor(landscape, storedOpen())); setRange(null); setHighlight(null); setAnimSel(null); }, [landscape]);
  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (!next) { setRange(null); setHighlight(null); setAnimSel(null); }
    if (!landscape) try { localStorage.setItem(OPEN_KEY, next ? "1" : "0"); } catch { /* storage unavailable */ }
  };

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(120, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const pps = userPps != null ? clampPps(userPps, width, duration) : defaultPps(width, duration);
  const ppsRef = useRef(pps);
  ppsRef.current = pps;
  const multicam = useMulticam(p.rid, timeline?.multicam);
  const reels = useReelUsage(p.rid, timeline);
  const changes = useChanges(p.rid, p.previous);
  const folds = useFolds(); // BL-175: the speaker lanes and the audio track rows fold

  useEffect(() => { if (video.playing) { setHighlight(null); setAnimSel(null); } }, [video.playing]);

  // The waveform is only fetched once the Audio track is selected (it is optional: no ffmpeg means no waveform).
  useEffect(() => {
    if (choice !== "audio" || wave || !duration || p.audioTracks?.length) return;
    let cancelled = false;
    void api.waveform(p.rid, Math.min(20000, Math.ceil(duration * 50))).then((w) => { if (!cancelled) setWave(w); });
    return () => { cancelled = true; };
  }, [choice, wave, duration, p.rid, !!p.audioTracks?.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickTrack = (c: TrackChoice) => {
    setChoice(c);
    saveTrack(format, c);
    setHighlight(null);
    setAnimSel(null);
  };

  // ---- range
  const composeRange = (start: number, end: number, entity: EntityRef | null) => {
    setRange(null);
    setHighlight(null);
    p.onComposeRange(start, end, entity);
  };
  const onRangePress = () => {
    if (range) { setRange(null); return; }
    if (animSel && hasAnim) {
      const id = animSel;
      setAnimSel(null);
      p.onComposeAnimation?.(id);
      return;
    }
    const bounds = rangeFromItem(highlight?.item);
    if (highlight && bounds) {
      const track = trackById(timeline, highlight.trackId);
      composeRange(bounds.start, bounds.end, track ? entityRef(track, highlight.item) : null);
      return;
    }
    video.pause();
    setRange({ start: video.time.get(), end: null });
  };

  const highlightedRange = rangeFromItem(highlight?.item);
  /** landscape: the slot scrolls (BL-028); keep the sub-rows and the picker in view when they grow or an animation is picked */
  const scrollSlotDown = () => requestAnimationFrame(() => { const slot = rootRef.current?.closest(".m-timeline-slot"); if (slot) slot.scrollTop = slot.scrollHeight; });
  useEffect(() => { if (landscape && animPickT != null) scrollSlotDown(); }, [landscape, animPickT, animSel]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickedAnim = animSel ? animations.find((a) => a.id === animSel) : undefined;
  const clearHighlight = (h: Highlight | null) => { setHighlight(h); setAnimSel(null); };

  return (
    <div className={`mt${open ? "" : " collapsed"}${landscape ? " ls" : ""}`} ref={rootRef}>
      <div className="mt-top">
        <MiniMap
          video={video} duration={duration} width={width} pps={pps} comments={p.comments} focusId={p.focusId} selection={p.selection} reels={reels}
          changes={changes} onSeek={p.onSeek} onFocusComment={p.onFocusComment}
        />
        {changes && changes.spans.length > 0 && <span className="mt-next-wrap"><NextChange view={changes} time={video.time} onSeek={p.onSeek} compact /></span>}
        <button
          className={`mt-toggle${open ? " open" : ""}`} onClick={toggleOpen} aria-expanded={open}
          aria-label={open ? "Hide timeline strip" : "Show timeline strip, tracks and Range"}
        >
          <ChevronIcon />
        </button>
      </div>
      {/* BL-120: what is under the mini-map scrolls in here when the picture needs the room (portrait; sideways the slot scrolls) */}
      <div className="mt-lanes">
      {open && <Strip
        {...p} width={width} pps={pps} choice={choice} wave={wave} highlight={highlight} range={range} setRange={setRange}
        setHighlight={clearHighlight} animOn={animOn && hasAnim} animSel={animSel} setAnimSel={setAnimSel} setAnimPickT={setAnimPickT} onGrow={scrollSlotDown}
        onZoom={(next) => setUserPps(next)} ppsRef={ppsRef} folds={folds}
      />}
      {open && reels.length > 0 && <PhoneReelsLane rid={p.rid} uses={reels} time={video.time} pps={pps} width={width} duration={duration} onSeek={p.onSeek} />}
      {open && !!multicam?.speakers.length && <PhoneMulticamLanes rid={p.rid} view={multicam} timeline={timeline} video={video} pps={pps} width={width} landscape={landscape} onSeek={p.onSeek} onUnmute={p.onUnmute} brands={p.brands} folds={folds} />}
      {open && animOn && hasAnim && animSel && animPickT != null && (() => {
        const present = animationsAt(animations, animPickT, 22 / Math.max(pps, 1));
        if (present.length < 2) return null;
        return (
          <div className="mt-animpick" role="group" aria-label="Animations at this moment: pick one to comment on">
            <span>At this moment</span>
            {present.map((a) => (
              <button
                key={a.id} data-pick={a.id} className={`k-${knownAnimKind(a.kind)}${a.id === animSel ? " selected" : ""}`} aria-pressed={a.id === animSel}
                onClick={() => { setAnimSel(a.id); p.onSeek(a.start); }}
              ><AnimKindIcon kind={knownAnimKind(a.kind)} />{a.label}</button>
            ))}
          </div>
        );
      })()}
      {open && <div className="mt-bar">
        {range ? (
          <RangeBar video={video} fps={fps} duration={duration} range={range} onCancel={() => setRange(null)} onConfirm={(s, e) => composeRange(s, e, null)} />
        ) : (
          <>
            <button
              className={`mt-range${highlightedRange || pickedAnim ? " has-target" : ""}`}
              onClick={onRangePress}
              disabled={!p.editable}
              title={highlightedRange || pickedAnim ? "Comment on the highlighted block" : "Mark a range: drag the strip to set where it ends"}
            >
              <RangeGlyph /> Range{pickedAnim ? <small>this animation</small> : highlightedRange ? <small>this {highlight!.trackId === "captions" ? "caption" : highlight!.trackId === "words" ? "word" : "block"}</small> : null}
            </button>
            {hasAnim && (
              <button
                className={`mt-anim-toggle${animOn ? " on" : ""}`} aria-pressed={animOn}
                onClick={() => { const next = !animOn; setAnimOn(next); saveAnimRow(next); if (!next) setAnimSel(null); }}
                title={animOn ? "Hide the Animations row" : "Show the Animations row"}
              ><AnimKindIcon kind="other" /> Animations</button>
            )}
            <div className="mt-chips" role="group" aria-label="Optional track">
              {options.map((o) => (
                <button key={o} className={choice === o ? "on" : ""} aria-pressed={choice === o} onClick={() => pickTrack(o)}>{TRACK_LABEL[o]}</button>
              ))}
            </div>
          </>
        )}
      </div>}
      </div>
      <VideoGestures video={video} />
    </div>
  );
}

const RangeGlyph = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
    <path d="M4 3v10M12 3v10M4 8h8" />
  </svg>
);

function RangeBar({ video, fps, duration, range, onCancel, onConfirm }: {
  video: VideoController; fps: number; duration: number; range: RangeDraft;
  onCancel: () => void; onConfirm: (start: number, end: number) => void;
}) {
  const now = useTime(video.time);
  const end = rangeEnd(range, now, fps, duration);
  const ready = rangeReady(range.start, end, fps);
  return (
    <div className="mt-rangebar">
      <button className="mt-cancel" onClick={onCancel} aria-label="Cancel range">✕</button>
      <span className="mt-range-readout" aria-live="polite">
        {formatTimecode(range.start, fps)} – {formatTimecode(end, fps)}
      </span>
      <button className="mt-confirm" disabled={!ready} onClick={() => onConfirm(range.start, end)}>Comment range</button>
    </div>
  );
}

// ---------------------------------------------------------------------- mini-map ----

function MiniMap({ video, duration, width, pps, comments, focusId, selection, reels, changes, onSeek, onFocusComment }: {
  video: VideoController; duration: number; width: number; pps: number; comments: Comment[]; focusId: string | null;
  /** the range being selected or commented (script selection, composer): drawn on the rail even when the strip is folded */
  selection: { start: number; end: number | null } | null;
  /** BL-126: where the reels are in the whole video */
  reels: ReelUse[];
  /** BL-168: the changed stretches since the previous version */
  changes: RoundChangesView | null;
  onSeek: (t: number) => void; onFocusComment: (id: string) => void;
}) {
  const time = useTime(video.time);
  const track = useRef<HTMLDivElement>(null);
  const scrubbing = useRef(false);
  const pct = (t: number) => (duration > 0 ? Math.min(100, Math.max(0, (t / duration) * 100)) : 0);
  const view = viewportFraction(time, pps, width, duration);

  const seekAt = (e: ReactPointerEvent) => {
    const b = track.current!.getBoundingClientRect();
    if (duration > 0) onSeek(Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)) * duration);
  };
  return (
    <div
      className="mm" role="slider" aria-label="Position in the video" aria-valuemin={0} aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(time)} tabIndex={0}
    >
      <div
        className="mm-track" ref={track}
        onPointerDown={(e) => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); scrubbing.current = true; seekAt(e); }}
        onPointerMove={(e) => { if (scrubbing.current) seekAt(e); }}
        onPointerUp={() => { scrubbing.current = false; }}
        onPointerCancel={() => { scrubbing.current = false; }}
      >
        <div className="mm-rail"><i style={{ width: `${pct(time)}%` }} /></div>
        <span className="mm-view" style={{ left: `${view.left * 100}%`, width: `${view.width * 100}%` }} aria-hidden />
        <ReelMarks uses={reels} duration={duration} />
        <ChangeMarks view={changes} duration={duration} />
        {selection && (
          <i
            className="mm-sel" data-mm-sel
            style={{ left: `${pct(selection.start)}%`, width: `${Math.max(1, pct(selection.end != null && selection.end > selection.start ? selection.end : selection.start) - pct(selection.start))}%` }}
          />
        )}
        {comments.map((c) => {
          const { start, end } = spanOf(c);
          return end > start ? (
            <i
              key={`r${c.id}`} className={`mm-range st-${c.agent.status}${isResolved(c) ? " resolved" : ""}`}
              style={{ left: `${pct(start)}%`, width: `${Math.max(0.5, pct(end) - pct(start))}%` }}
            />
          ) : null;
        })}
        {comments.map((c) => (
          <button
            key={c.id}
            className={`mm-marker st-${c.agent.status}${isResolved(c) ? " resolved" : ""}${c.id === focusId ? " focus" : ""}`}
            style={{ left: `${pct(c.anchor.time?.start ?? 0)}%` }}
            aria-label={`Comment ${c.id.replace(/^c-0*/, "#")}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onFocusComment(c.id)}
          />
        ))}
        <span className="mm-playhead" style={{ left: `${pct(time)}%` }} aria-hidden />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------- strip ----

type StripProps = Props & {
  width: number; pps: number; choice: TrackChoice; wave: Waveform | null; highlight: Highlight | null;
  range: RangeDraft | null; setRange: (r: RangeDraft | null) => void; setHighlight: (h: Highlight | null) => void;
  onZoom: (pps: number) => void; ppsRef: React.MutableRefObject<number>;
  folds: Folds;
  animOn: boolean; animSel: string | null; setAnimSel: (id: string | null) => void; setAnimPickT: (t: number | null) => void; onGrow: () => void;
};

const hueOf = (s: string) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);

function Strip(p: StripProps) {
  const { video, duration, fps, width, pps, choice, timeline } = p;
  const { TICK_H, CM_H, FILM_H, LANE_H, ANIM_H: ANIM_ROW_H } = p.landscape ? LS : { TICK_H: BASE_TICK_H, CM_H: BASE_CM_H, FILM_H: BASE_FILM_H, LANE_H: BASE_LANE_H, ANIM_H: BASE_ANIM_H };
  const animations = p.animations ?? [];
  const animCounts = useMemo(() => animationCommentCounts(p.comments), [p.comments]);
  const [animExpanded, setAnimExpanded] = useState(false);
  const SUB = p.landscape ? ANIM_SUB.landscape : ANIM_SUB.portrait;
  const animLayout = useMemo(
    () => layoutAnimRows(animations.map((a) => ({ start: a.start, end: Math.max(animEnd(a) ?? a.start, a.start + (SUB.pitch - 4) / pps) })), SUB.cap, animExpanded),
    [animations, pps, SUB.pitch, SUB.cap, animExpanded],
  );
  const now = useTime(video.time);
  const center = width / 2;
  const viewRef = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<
    | { kind: "drag"; x0: number; t0: number; moved: boolean; wasPlaying: boolean }
    | { kind: "pinch"; dist0: number; pps0: number }
    | null
  >(null);
  const handleDrag = useRef<{ which: "in" | "out"; x0: number; t0: number } | null>(null);

  const aspect = video.size.w && video.size.h ? video.size.w / video.size.h : 16 / 9;
  const thumbW = Math.max(20, Math.round(FILM_H * aspect));
  const { t0, t1 } = visibleSpan(now, pps, width);

  // ---- tracks (only the selected one is indexed)
  const cutsIdx = useMemo(() => { const t = trackById(timeline, "cuts"); return t ? indexTrack(t) : null; }, [timeline]);
  const laneTrack = useMemo(() => itemsTrackFor(timeline, choice), [timeline, choice]);
  const laneIdx = useMemo(() => (laneTrack ? indexTrack(laneTrack) : null), [laneTrack]);

  // BL-174: with separate audio tracks the Audio choice is a stack of rows, plus room for the speakers' marks under them
  const audioTracks = choice === "audio" && p.audioTracks?.length ? p.audioTracks : null;
  const laneH = choice === "none" ? 0 : audioTracks ? phoneAudioHeight(audioTracks, p.folds, p.landscape) + (laneIdx?.items.length ? SPEAKER_MARKS_H : 0) : LANE_H;

  // ---- thumbnails
  const [, setThumbVersion] = useState(0);
  const thumbs = useRef<ThumbCache | null>(null);
  useEffect(() => {
    const c = new ThumbCache(p.videoUrl, fps, FILM_H, () => setThumbVersion((v) => v + 1));
    thumbs.current = c;
    return () => { c.dispose(); thumbs.current = null; };
  }, [p.videoUrl, fps]);
  const slotDur = thumbW / pps;
  const slots = filmSlots(t0, t1, slotDur, duration);
  const wanted = slots
    .map((s) => ({ f: thumbFrame(s.mid, fps), d: Math.abs(s.mid - now) }))
    .sort((a, b) => a.d - b.d)
    .map((s) => s.f);
  const wantedKey = wanted.join(",");
  useEffect(() => { if (p.videoUrl) thumbs.current?.want(wanted); }, [wantedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- gestures
  const tap = (clientX: number, clientY: number) => {
    const rect = viewRef.current!.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const t = xToTime(x, video.time.get(), p.ppsRef.current, center);
    if (y >= TICK_H && y < TICK_H + CM_H) {
      // Comment lane: the nearest comment within a finger's reach, else just seek.
      let best: { c: Comment; d: number } | null = null;
      for (const c of p.comments) {
        const { start, end } = spanOf(c);
        const d = t >= start && t <= end ? 0 : Math.min(Math.abs(t - start), Math.abs(t - end)) * p.ppsRef.current;
        if (d <= 22 && (!best || d < best.d)) best = { c, d };
      }
      if (best) { p.setHighlight(null); p.onFocusComment(best.c.id); return; }
    } else if (p.animOn && y >= TICK_H + CM_H + FILM_H + laneH) {
      // Animations row (BL-091): sub-rows; the block of the tapped sub-row under the finger, else the latest-start one near it.
      // The picker under the strip lists everything present at that moment, so nothing is chosen blind.
      const reach = 22 / p.ppsRef.current;
      const rowY = y - (TICK_H + CM_H + FILM_H + laneH);
      const row = Math.min(animLayout.shown - 1, Math.max(0, Math.floor((rowY - SUB.pad / 2) / SUB.pitch)));
      let hit: ScriptAnimation | undefined;
      let hitRow = false;
      animations.forEach((a, i) => {
        if (animLayout.hidden.includes(i)) return;
        const end = animEnd(a) ?? a.start;
        if (!(t >= a.start - reach && t <= end + reach)) return;
        const inRow = animLayout.rows[i] === row;
        if (!hit || (inRow && !hitRow) || (inRow === hitRow && a.start >= hit.start)) { hit = a; hitRow = inRow; }
      });
      if (hit) {
        p.setHighlight(null);
        p.setAnimSel(hit.id);
        p.setAnimPickT(t);
        p.onSeek(hit.start);
        return;
      }
    } else if (y >= TICK_H + CM_H) {
      const inLane = y >= TICK_H + CM_H + FILM_H;
      const idx = inLane ? laneIdx : cutsIdx;
      const hit = idx ? itemAt(idx.items, t) : undefined;
      if (hit && idx) {
        p.setHighlight({ trackId: idx.track.id, item: hit });
        p.onSeek(hit.start);
        return;
      }
    }
    p.setHighlight(null);
    p.onSeek(Math.min(Math.max(0, t), duration));
  };

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) {
      gesture.current = { kind: "drag", x0: e.clientX, t0: video.time.get(), moved: false, wasPlaying: video.playing };
    } else if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = { kind: "pinch", dist0: Math.hypot(a.x - b.x, a.y - b.y), pps0: p.ppsRef.current };
    } else {
      gesture.current = null;
    }
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pt = pointers.current.get(e.pointerId);
    if (!pt) return;
    pt.x = e.clientX; pt.y = e.clientY;
    const g = gesture.current;
    if (!g) return;
    if (g.kind === "pinch") {
      const [a, b] = [...pointers.current.values()];
      if (a && b) p.onZoom(pinchPps(g.pps0, g.dist0, Math.hypot(a.x - b.x, a.y - b.y), width, duration));
      return;
    }
    const dx = e.clientX - g.x0;
    if (!g.moved && Math.abs(dx) < DRAG_SLOP_PX) return;
    if (!g.moved) { g.moved = true; if (g.wasPlaying) video.pause(); }
    p.onSeek(dragTime(g.t0, dx, p.ppsRef.current, duration));
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(e.pointerId)) return;
    const g = gesture.current;
    if (pointers.current.size === 0) gesture.current = null;
    else if (g?.kind === "pinch") gesture.current = null; // the remaining finger does nothing until all are up
    if (!g || g.kind !== "drag") return;
    if (!g.moved) tap(e.clientX, e.clientY);
    else if (g.wasPlaying) video.play();
  };
  const cancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size === 0) gesture.current = null;
  };

  // ---- range handles (44px wide, they never scroll the strip)
  const rangeStart = p.range?.start ?? 0;
  const rangeStop = p.range ? rangeEnd(p.range, now, fps, duration) : 0;
  const hDown = (which: "in" | "out") => (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    handleDrag.current = { which, x0: e.clientX, t0: which === "in" ? rangeStart : rangeStop };
  };
  const hMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const h = handleDrag.current;
    if (!h || !p.range) return;
    e.stopPropagation();
    const t = h.t0 + (e.clientX - h.x0) / p.ppsRef.current;
    const next = moveHandle(h.which, t, { start: rangeStart, end: rangeStop }, fps, duration);
    p.setRange(h.which === "in" ? { start: next.start, end: p.range.end } : { start: next.start, end: next.end });
  };
  const hUp = (e: ReactPointerEvent<HTMLDivElement>) => { e.stopPropagation(); handleDrag.current = null; };

  // ---- drawing helpers
  const xOf = (t: number) => t * pps;
  const step = tickStep(pps, 64);
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  const ticks: number[] = [];
  for (let t = Math.max(0, Math.floor(t0 / step) * step); t <= Math.min(t1, duration) + 1e-9; t += step) ticks.push(Math.round(t * 1000) / 1000);
  const commentsHere = p.comments.filter((c) => { const s = spanOf(c); return s.end >= t0 && s.start <= t1; });
  const cutLines = cutsIdx ? visibleItems(cutsIdx, t0, t1) : [];
  const selection = p.range ? { start: rangeStart, end: rangeStop } : p.selection && p.selection.end != null ? { start: p.selection.start, end: p.selection.end } : null;
  const hl = p.highlight ? rangeFromItem(p.highlight.item) : null;
  const animH = p.animOn ? animLayout.shown * SUB.pitch + SUB.pad : 0;
  const animTop = TICK_H + CM_H + FILM_H + laneH;
  const height = animTop + animH;

  return (
    <div className="ms" style={{ height }}>
      <div
        className="ms-view" ref={viewRef} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel}
        role="group" aria-label="Timeline strip: drag to move, pinch to zoom, tap a block to highlight it"
      >
        {/* waveform is drawn for the window on screen, not translated with the content */}
        {audioTracks && (
          <PhoneAudioRows
            rid={p.rid} tracks={audioTracks} duration={duration} now={now} pps={pps} width={width} landscape={p.landscape} top={TICK_H + CM_H + FILM_H} folds={p.folds} volumes={p.volumes}
          />
        )}
        {choice === "audio" && !audioTracks && p.wave && (
          <WaveCanvas wave={p.wave} now={now} pps={pps} width={width} top={TICK_H + CM_H + FILM_H} height={LANE_H} />
        )}
        <div className="ms-content" style={{ transform: `translate3d(${timeToX(0, now, pps, center)}px,0,0)` }}>
          {ticks.map((t) => (
            <span key={t} className="ms-tick" style={{ left: xOf(t) }}><span>{formatClock(t, decimals)}</span></span>
          ))}
          {commentsHere.map((c) => {
            const { start, end } = spanOf(c);
            const isRange = end > start;
            return (
              <i
                key={c.id}
                className={`ms-cm st-${c.agent.status}${isRange ? " range" : ""}${isResolved(c) ? " resolved" : ""}${c.id === p.focusId ? " focus" : ""}`}
                style={{ left: xOf(start), width: isRange ? Math.max(6, (end - start) * pps) : undefined, top: TICK_H }}
              />
            );
          })}
          <div className="ms-film" style={{ top: TICK_H + CM_H, height: FILM_H }}>
            {slots.map((s) => {
              const url = thumbs.current?.get(thumbFrame(s.mid, fps));
              const style: CSSProperties = { left: xOf(s.start), width: thumbW, ...(url ? { backgroundImage: `url(${url})` } : {}) };
              return <i key={s.k} className="ms-thumb" style={style} data-ready={url ? "1" : "0"} />;
            })}
            {cutLines.map((it) => <i key={it.id} className="ms-cutline" style={{ left: xOf(it.start) }} />)}
          </div>
          {laneIdx && choice !== "none" && (
            <div className="ms-lane" style={{ top: TICK_H + CM_H + FILM_H, height: laneH }}>
              <LaneItems idx={laneIdx} choice={choice} t0={t0} t1={t1} pps={pps} />
            </div>
          )}
          {p.animOn && (
            <div className="ms-anims" style={{ top: animTop, height: animH }}>
              {animations.map((a, i) => ({ a, i })).filter(({ a, i }) => (animEnd(a) ?? a.start) >= t0 && a.start <= t1 && !animLayout.hidden.includes(i)).map(({ a, i }) => {
                const end = animEnd(a);
                const w = Math.max(ANIM_ROW_H - 4, ((end ?? a.start) - a.start) * pps);
                const n = animCounts.get(a.id) ?? 0;
                const sel = p.animSel === a.id || p.animationId === a.id;
                return (
                  <i
                    key={a.id} data-anim={a.id} title={animTitle(a)}
                    className={`ms-anim k-${knownAnimKind(a.kind)}${end == null ? " point" : ""}${sel ? " selected" : ""}${n ? " has-comments" : ""}`}
                    style={{ left: xOf(a.start), width: w, top: SUB.pad / 2 + animLayout.rows[i] * SUB.pitch, bottom: "auto", height: SUB.pitch - 4 }}
                  >
                    <AnimKindIcon kind={knownAnimKind(a.kind)} />
                    {w > 52 && <span>{a.label}</span>}
                    {n > 0 && <b className="anim-badge">{n}</b>}
                  </i>
                );
              })}
            </div>
          )}
          {selection && (
            <div className="ms-sel" style={{ left: xOf(selection.start), width: Math.max(2, (selection.end - selection.start) * pps), top: TICK_H, height: height - TICK_H }} />
          )}
          {hl && (
            <div className="ms-active" style={{ left: xOf(hl.start), width: Math.max(3, (hl.end - hl.start) * pps), top: TICK_H + CM_H, height: height - TICK_H - CM_H }} />
          )}
          {p.range && (
            <>
              <div
                className="ms-handle in" style={{ left: xOf(rangeStart) - 44, height: height - TICK_H, top: TICK_H }}
                onPointerDown={hDown("in")} onPointerMove={hMove} onPointerUp={hUp} onPointerCancel={hUp} role="slider" aria-label="Range start"
              ><b /></div>
              <div
                className="ms-handle out" style={{ left: xOf(rangeStop), height: height - TICK_H, top: TICK_H }}
                onPointerDown={hDown("out")} onPointerMove={hMove} onPointerUp={hUp} onPointerCancel={hUp} role="slider" aria-label="Range end"
              ><b /></div>
            </>
          )}
        </div>
        {p.animOn && animLayout.total > SUB.cap && (
          <button
            className="ms-anim-more" style={{ top: animTop + 2 }} aria-expanded={animExpanded}
            aria-label={animExpanded ? "Collapse animation sub-rows" : `Show ${animLayout.hidden.length} more overlapping animations`}
            onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}
            onClick={() => { setAnimExpanded((v) => !v); if (p.landscape) p.onGrow(); }}
          >{animExpanded ? "Less" : `+${animLayout.hidden.length}`}</button>
        )}
        <div className="ms-head" aria-hidden><span className="ms-tc">{formatTimecode(now, fps)}</span></div>
      </div>
    </div>
  );
}

function LaneItems({ idx, choice, t0, t1, pps }: { idx: ReturnType<typeof indexTrack>; choice: TrackChoice; t0: number; t1: number; pps: number }) {
  const items = visibleItems(idx, t0, t1);
  if (items.length > DENSE_ITEMS) {
    return (
      <>
        {mergeRuns(items, 3 / pps).map((r, i) => <i key={i} className="ms-block dense" style={{ left: r.start * pps, width: Math.max(2, (r.end - r.start) * pps) }} />)}
      </>
    );
  }
  const speakers = choice === "audio";
  return (
    <>
      {items.map((it) => {
        const w = Math.max(2, (itemEnd(it) - it.start) * pps);
        const style = { left: it.start * pps, width: w, ...(it.type === "speaker" ? { "--hue": hueOf(String(it.meta?.speaker ?? it.label ?? it.id)) } : {}) } as CSSProperties;
        return (
          <i key={it.id} className={`ms-block type-${it.type}${speakers ? " speaker" : ""}`} style={style}>
            {w > 22 && !speakers ? <span>{it.label ?? ""}</span> : speakers && w > 40 ? <span>{it.label ?? ""}</span> : null}
          </i>
        );
      })}
    </>
  );
}

/** Peaks for the window on screen only, at most 2x pixel density. */
function WaveCanvas({ wave, now, pps, width, top, height }: { wave: Waveform; now: number; pps: number; width: number; top: number; height: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(width * dpr), ph = Math.round(height * dpr);
    if (canvas.width !== pw) canvas.width = pw;
    if (canvas.height !== ph) canvas.height = ph;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = getComputedStyle(canvas).getPropertyValue("--wave").trim() || "#5a78d6";
    const bps = wave.buckets / Math.max(wave.duration, 1e-6);
    const perPx = bps / pps;
    const mid = height / 2 - 3;
    for (let x = 0; x < width; x++) {
      const t = xToTime(x, now, pps, width / 2);
      if (t < 0 || t > wave.duration) continue;
      const b0 = Math.floor(t * bps);
      const b1 = Math.max(b0 + 1, Math.ceil(b0 + perPx));
      let peak = 0;
      for (let b = b0; b < b1 && b < wave.peaks.length; b++) peak = Math.max(peak, wave.peaks[b] ?? 0);
      const h = Math.max(1, peak * (height - 12));
      ctx.fillRect(x, mid - h / 2 + 3, 1, h);
    }
  }, [wave, now, pps, width, height]);
  return <canvas ref={ref} className="ms-wave" style={{ top, width, height }} aria-hidden />;
}

// ------------------------------------------------------------------ video gestures ----

/**
 * Gestures on the video itself (the stage lives in Player; this attaches to it from outside so Player stays untouched):
 * double tap on the left/right half skips -/+1 s, press and hold plays at 2x until release.
 * A single tap still reaches the video's own play/pause handler; two taps toggle twice, so a double tap leaves playback as it was.
 */
function VideoGestures({ video }: { video: VideoController }) {
  const stage = video.element?.parentElement ?? null;
  const [flash, setFlash] = useState<{ n: number; side: "back" | "forward" } | null>(null);
  const [fast, setFast] = useState(false);
  const flashN = useRef(0);
  // The controller object is new on every render: read it through a ref so the listeners (and their tap/hold state) survive re-renders.
  const videoRef = useRef(video);
  videoRef.current = video;
  const el = video.element;

  const showFlash = useCallback((side: "back" | "forward") => {
    const n = ++flashN.current;
    setFlash({ n, side });
    setTimeout(() => { if (flashN.current === n) setFlash(null); }, 600);
  }, []);

  useEffect(() => {
    if (!stage || !el) return;
    let lastTap: { at: number; side: string } | null = null;
    let down: { id: number; x: number; y: number; timer: number } | null = null;
    let held: { rate: number; wasPaused: boolean } | null = null;
    let swallowClick = false;

    const blocked = (target: EventTarget | null) =>
      !!(target as HTMLElement | null)?.closest?.(".frame-layer.drawing, .region-rect, .region-point, .handle, .stage-hint, button");

    const release = () => {
      if (down) { clearTimeout(down.timer); down = null; }
      if (held) {
        el.playbackRate = held.rate;
        if (held.wasPaused) el.pause();
        held = null;
        setFast(false);
      }
    };
    const onDown = (e: PointerEvent) => {
      swallowClick = false;
      if (blocked(e.target) || (e.pointerType === "mouse" && e.button !== 0)) return;
      if (down) { release(); return; } // a second finger cancels the hold
      const id = e.pointerId;
      down = {
        id, x: e.clientX, y: e.clientY,
        timer: window.setTimeout(() => {
          held = { rate: el.playbackRate, wasPaused: el.paused };
          swallowClick = true;
          el.playbackRate = HOLD_RATE;
          if (el.paused) void el.play().catch(() => {});
          setFast(true);
        }, LONG_PRESS_MS),
      };
    };
    const onMove = (e: PointerEvent) => {
      if (down && e.pointerId === down.id && !held && Math.hypot(e.clientX - down.x, e.clientY - down.y) > TAP_SLOP_PX) { clearTimeout(down.timer); down = null; }
    };
    const onUp = (e: PointerEvent) => {
      if (!down || e.pointerId !== down.id) return;
      if (held) { release(); return; }
      clearTimeout(down.timer);
      down = null;
      const r = stage.getBoundingClientRect();
      const side = tapSide(e.clientX, r.left, r.width);
      const at = performance.now();
      if (isDoubleTap(lastTap, at, side)) {
        lastTap = null;
        videoRef.current.nudge(side === "back" ? -SKIP_SECONDS : SKIP_SECONDS);
        showFlash(side);
      } else {
        lastTap = { at, side };
      }
    };
    // After a hold the browser still fires a click: keep it from toggling play/pause.
    const onClick = (e: MouseEvent) => {
      if (swallowClick) { swallowClick = false; e.stopPropagation(); e.preventDefault(); }
    };
    stage.addEventListener("pointerdown", onDown);
    stage.addEventListener("pointermove", onMove);
    stage.addEventListener("pointerup", onUp);
    stage.addEventListener("pointercancel", release);
    stage.addEventListener("click", onClick, true);
    return () => {
      release();
      stage.removeEventListener("pointerdown", onDown);
      stage.removeEventListener("pointermove", onMove);
      stage.removeEventListener("pointerup", onUp);
      stage.removeEventListener("pointercancel", release);
      stage.removeEventListener("click", onClick, true);
    };
  }, [stage, el, showFlash]);

  if (!stage) return null;
  return createPortal(
    <>
      {flash && <div key={flash.n} className={`vg-flash ${flash.side}`} aria-hidden>{flash.side === "back" ? "−" : "+"}{SKIP_SECONDS} s</div>}
      {fast && <div className="vg-fast" role="status">{HOLD_RATE}×</div>}
    </>,
    stage,
  );
}

