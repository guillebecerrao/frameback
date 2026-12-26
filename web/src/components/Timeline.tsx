import {
  Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode,
} from "react";
import type { LiveTrackView, Waveform } from "@core/api";
import type { Comment, EntityRef, Review, ScriptAnimation, Timeline as TimelineData, TimelineItem } from "@core/schema";
import { useTime, type TimeStore } from "../hooks/useVideo";
import { animationCommentCounts, animEnd, layoutAnimRows, animTitle, knownAnimKind } from "../lib/animations";
import { isResolved, spanOf } from "../lib/comments";
import { AnimKindIcon } from "./icons";
import { DesktopAudioLanes } from "./AudioTrackLanes";
import { FoldedLane, FoldLabel } from "./FoldLabel";
import { useFolds } from "../hooks/useFolds";
import type { Volumes } from "../hooks/useVolumes";
import { broadestFirst, FOLDED_H, foldId, foldPlan, groupOfTrack, LANE_GROUPS, type GroupId } from "../lib/lanes";
import { coverage, deliverableSources, orderedLanes } from "../lib/multicam";
import { soundRuns } from "../lib/audioTracks";
import { changeTitle } from "../lib/changes";
import { speakerStyles } from "../lib/speakers";
import { reelHue, reelRuns } from "../lib/reelUsage";
import { DesktopMulticamLanes, FILM_KEY, useMulticam, type OnUnmute } from "./MulticamLanes";
import type { ProjectBrands } from "@core/brands";
import { DesktopReelsLane, useReelUsage } from "./ReelsLane";
import { GroupLane, type GroupMark } from "./GroupLane";
import { DesktopChangesLane, kindClass, NextChange, useChangeHere, useChanges } from "./ChangesLane";
import { clamp, formatClock, formatSpan } from "../lib/time";
import { isCoarsePointer } from "../lib/touch";
import {
  indexTrack, itemEnd, mergeRuns, packRows, tickStep, visibleItems, visibleWindow, type IndexedTrack,
} from "../lib/virtual";

export const GUTTER = 128;
const RULER_H = 26;
const MAX_PPS = 800;
const WORDS_LABEL_MIN_PPS = 70;
const MARKER_LABEL_MIN_PPS = 40;
const DRAG_THRESHOLD_PX = 4;
const DENSE_MIN_ITEMS = 300;
const DENSE_PX_PER_ITEM = 6;

export interface TimelineProps {
  /** BL-118: the review, for the multicam lanes (none without it) */
  rid?: string;
  /** BL-168: the previous version's name (owner and local only); null = no "what changed" */
  previous?: string | null;
  timeline: TimelineData | null;
  timelineInfo: Review["timeline"];
  fps: number;
  duration: number;
  comments: Comment[];
  time: TimeStore;
  /** range (or in-only point) about to be commented on */
  selection: { start: number; end: number | null } | null;
  entity: EntityRef | null;
  focusId: string | null;
  waveform: Waveform | null;
  /** BL-174: the audio tracks of a live version; when there are any, one lane each replaces the single Audio lane */
  audioTracks?: LiveTrackView[];
  /** BL-176: the owner's volume of each of them */
  volumes: Volumes;
  height: number;
  onHeight: (h: number) => void;
  onSeek: (t: number) => void;
  onPickEntity: (trackId: string, item: TimelineItem) => void;
  onRange: (start: number, end: number) => void;
  onFocusComment: (id: string) => void;
  /** BL-163: the owner asks not to mute a speaker (absent = muted stretches only shown) */
  onUnmute?: OnUnmute;
  /** BL-165: the project's brands (a brand chip on the lane of the speaker it goes with) */
  brands?: ProjectBrands | null;
  /** BL-079: the script's animations (Remotion renders), in time order; empty = no Animations row */
  animations?: ScriptAnimation[];
  /** the animation being commented on (its composer is open) */
  animationId?: string | null;
  /** a block of the Animations row was picked: seek to it and start a comment on it */
  onPickAnimation?: (a: ScriptAnimation) => void;
}

interface View { left: number; width: number }

export function Timeline(p: TimelineProps) {
  const { duration, time } = p;
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ left: 0, width: 800 });
  const [userPps, setUserPps] = useState<number | null>(null);
  const [warningsOpen, setWarningsOpen] = useState(false);
  const pendingScroll = useRef<number | null>(null);
  const interacting = useRef(false);
  // Finger: tapping a block only seeks and highlights it; commenting is the explicit Comment action.
  const [touchPick, setTouchPick] = useState<{ track: string; id: string } | null>(null);
  const [touchAnim, setTouchAnim] = useState<string | null>(null);
  const folds = useFolds();
  const animations = p.animations ?? [];
  const animCounts = useMemo(() => animationCommentCounts(p.comments), [p.comments]);
  const pickAnim = (a: ScriptAnimation) => {
    if (!isCoarsePointer()) { p.onPickAnimation?.(a); return; }
    setTouchAnim(a.id);
    p.onSeek(a.start);
  };
  const pick = (trackId: string, item: TimelineItem) => {
    if (!isCoarsePointer()) { p.onPickEntity(trackId, item); return; }
    setTouchPick({ track: trackId, id: item.id });
    p.onSeek(item.start);
  };

  const fit = Math.max(0.5, (view.width - GUTTER - 24) / Math.max(duration, 1));
  const pps = clamp(userPps ?? fit, fit, MAX_PPS);
  const ppsRef = useRef(pps);
  ppsRef.current = pps;
  const viewRef = useRef(view);
  viewRef.current = view;
  const contentW = GUTTER + Math.max(duration, 1) * pps;

  const multicam = useMulticam(p.rid, p.timeline?.multicam);
  const reels = useReelUsage(p.rid, p.timeline);
  const changes = useChanges(p.rid, p.previous);
  const indexed = useMemo<IndexedTrack[]>(() => (p.timeline?.tracks ?? []).map(indexTrack), [p.timeline]);

  // ---- viewport tracking
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    let raf = 0;
    const read = () => {
      raf = 0;
      setView((v) => (v.left === sc.scrollLeft && v.width === sc.clientWidth ? v : { left: sc.scrollLeft, width: sc.clientWidth }));
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(read); };
    read();
    sc.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(sc);
    return () => {
      sc.removeEventListener("scroll", schedule);
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, []);

  // ---- zoom
  const zoomAt = useCallback((next: number, clientX: number) => {
    const sc = scrollRef.current;
    if (!sc) return;
    const x = clientX - sc.getBoundingClientRect().left;
    const tAt = (sc.scrollLeft + x - GUTTER) / ppsRef.current;
    const target = clamp(next, 0.0001, MAX_PPS);
    pendingScroll.current = tAt * Math.max(target, 0) + GUTTER - x;
    setUserPps(target);
  }, []);

  useLayoutEffect(() => {
    const sc = scrollRef.current;
    if (sc && pendingScroll.current != null) {
      sc.scrollLeft = Math.max(0, pendingScroll.current);
      pendingScroll.current = null;
    }
  }, [pps]);

  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    // Wheel notches arrive faster than a render: fold them into one zoom per animation frame.
    const acc = { factor: 1, x: 0, raf: 0 };
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      acc.factor *= Math.exp(-e.deltaY * 0.002);
      acc.x = e.clientX;
      if (acc.raf) return;
      acc.raf = requestAnimationFrame(() => {
        acc.raf = 0;
        const f = acc.factor;
        acc.factor = 1;
        zoomAt(ppsRef.current * f, acc.x);
      });
    };
    sc.addEventListener("wheel", onWheel, { passive: false });
    return () => { sc.removeEventListener("wheel", onWheel); cancelAnimationFrame(acc.raf); };
  }, [zoomAt]);

  // ---- keep the playhead in view
  useEffect(() => time.subscribe(() => {
    const sc = scrollRef.current;
    if (!sc || interacting.current) return;
    const x = GUTTER + time.get() * ppsRef.current;
    const { left, width } = viewRef.current;
    if (x < left + GUTTER + 8 || x > left + width - 24) sc.scrollLeft = Math.max(0, x - GUTTER - (width - GUTTER) * 0.3);
  }), [time]);

  const timeAt = (clientX: number) => {
    const rect = contentRef.current!.getBoundingClientRect();
    return clamp((clientX - rect.left - GUTTER) / ppsRef.current, 0, duration);
  };

  const { t0, t1 } = visibleWindow(view.left, view.width, pps, GUTTER);
  const sliderValue = fit >= MAX_PPS ? 0 : Math.log(pps / fit) / Math.log(MAX_PPS / fit);
  const warnings = p.timelineInfo?.warnings ?? [];

  // BL-175: every lane there is, with its group and its fold id(s); LANE_GROUPS decides the order of the groups.
  // `node(hidden)` is the lane (hidden = its group is folded), `marks` what it puts on the folded group's strip.
  const blocks: { key: string; group: GroupId; ids: string[]; node: (hidden: boolean) => ReactNode; marks: () => GroupMark[] }[] = [];
  const add = (group: GroupId, ids: string[], node: (hidden: boolean) => ReactNode, marks: () => GroupMark[], key = ids[0]) => {
    if (ids.length) blocks.push({ key, group, ids, node, marks });
  };
  const fold = (id: string) => ({ folded: folds.folded(id), onToggle: () => folds.toggle(id) });
  const onScreen = (start: number, end: number) => end >= t0 && start <= t1;
  /** plain marks of one lane: the stretches on screen */
  const stretches = (key: string, spans: { start: number; end: number }[], extra: Partial<GroupMark> = {}): GroupMark[] =>
    spans.filter((s) => onScreen(s.start, s.end)).map((s) => ({ className: "fold-mark", ...extra, key: `${key}:${s.start}`, start: s.start, end: s.end }));
  const reviewFolded = folds.folded(foldId.group("review"));
  const changeHere = useChangeHere(changes, time, reviewFolded);

  add("review", [foldId.comments],
    (hidden) => (hidden ? null : <CommentsLane comments={p.comments} pps={pps} focusId={p.focusId} onFocus={p.onFocusComment} t0={t0} t1={t1} {...fold(foldId.comments)} />),
    () => p.comments.flatMap((c) => {
      const { start, end } = spanOf(c);
      if (!onScreen(start, end)) return [];
      return [{
        key: c.id, start, end,
        className: `cm st-${c.agent.status}${isResolved(c) ? " resolved" : ""}${end > start ? " range" : " point"}${c.id === p.focusId ? " focus" : ""}`,
        onClick: () => p.onFocusComment(c.id), title: `Comment ${c.id}`,
      }];
    }));
  if (changes && changes.spans.length > 0) {
    add("review", [foldId.changes],
      (hidden) => (hidden ? null : <DesktopChangesLane view={changes} time={time} pps={pps} t0={t0} t1={t1} gutter={GUTTER} onSeek={p.onSeek} {...fold(foldId.changes)} />),
      () => changes.spans.flatMap((s, i) => (onScreen(s.start, s.end + 4 / pps) ? [{
        key: `chg:${s.start}`, start: s.start, end: s.end, className: `${kindClass(s)}${i === changeHere ? " focus" : ""}`, onClick: () => p.onSeek(s.start), title: `Change ${changeTitle(s)}`,
      }] : [])));
  }
  if (reels.length > 0 && p.rid) {
    const rid = p.rid;
    add("review", [foldId.reels],
      (hidden) => (hidden ? null : <DesktopReelsLane rid={rid} uses={reels} time={time} pps={pps} t0={t0} t1={t1} gutter={GUTTER} viewLeft={view.left} timeAt={timeAt} onSeek={p.onSeek} {...fold(foldId.reels)} />),
      () => reelRuns(reels, pps, 3).runs.flatMap((r) => stretches(`reel:${r.use.piece}`, [r], { className: "fold-mark gm-reel", hue: reelHue(reels, r.use.piece) })));
  }
  if (multicam && p.rid) {
    const rid = p.rid;
    const lanes = orderedLanes(multicam);
    const film = multicam.film !== false;
    add("picture", [...(film ? [FILM_KEY] : []), ...lanes.map((l) => l.id)],
      (hidden) => (
        <DesktopMulticamLanes
          rid={rid} view={multicam} timeline={p.timeline} pps={pps} t0={t0} t1={t1} viewLeft={view.left} viewWidth={view.width} gutter={GUTTER} timeAt={timeAt} onSeek={p.onSeek} onUnmute={p.onUnmute} brands={p.brands} folds={folds} hidden={hidden}
        />
      ),
      () => {
        const styles = speakerStyles(p.timeline);
        return broadestFirst([
          ...(film ? [stretches("film", coverage(deliverableSources(multicam.duration), t0, t1).map((c) => ({ start: c.outStart, end: c.outEnd })), { color: "#39415a" })] : []),
          ...lanes.map((l) => stretches(`lane:${l.id}`, coverage(l.sources, t0, t1).map((c) => ({ start: c.outStart, end: c.outEnd })), { color: styles.get(l.id)?.color ?? "#5cc8ff" })),
        ]);
      }, "multicam");
  }
  if (animations.length > 0) {
    add("picture", [foldId.animations],
      (hidden) => (hidden ? null : (
        <AnimationsLane
          animations={animations} counts={animCounts} pps={pps} t0={t0} t1={t1} fps={p.fps}
          selected={p.animationId ?? null} touchSelected={touchAnim} onPick={pickAnim}
          onComment={(a) => p.onPickAnimation?.(a)} timeAt={timeAt} onSeek={p.onSeek} {...fold(foldId.animations)}
        />
      )),
      () => animations.flatMap((a) => stretches(a.id, [{ start: a.start, end: animEnd(a) ?? a.start }], {
        className: `fold-mark gm-anim k-${knownAnimKind(a.kind)}${p.animationId === a.id || touchAnim === a.id ? " focus" : ""}`,
      })));
  }
  if (p.audioTracks?.length && p.rid) {
    const rid = p.rid;
    const tracks = p.audioTracks;
    add("audio", tracks.map((t) => foldId.audio(t.id)),
      (hidden) => (
        <DesktopAudioLanes
          rid={rid} tracks={tracks} duration={duration} pps={pps} t0={t0} t1={t1} viewLeft={view.left} viewWidth={view.width} gutter={GUTTER} timeAt={timeAt} onSeek={p.onSeek} folds={folds} hidden={hidden} volumes={p.volumes}
        />
      ),
      () => stretches("audio", soundRuns(tracks), { className: "fold-mark gm-audio" }), "audio");
  } else if (p.waveform) {
    const wave = p.waveform;
    add("audio", [foldId.wave],
      (hidden) => (hidden ? null : <WaveformLane wave={wave} duration={duration} pps={pps} view={view} timeAt={timeAt} onSeek={p.onSeek} {...fold(foldId.wave)} />),
      () => stretches("wave", [{ start: 0, end: duration }], { className: "fold-mark gm-audio" }));
  }
  for (const idx of indexed) {
    const id = foldId.track(idx.track.id);
    add(groupOfTrack(idx.track), [id],
      (hidden) => (hidden ? null : <TrackLane idx={idx} pps={pps} t0={t0} t1={t1} fps={p.fps} entity={p.entity} touchPick={touchPick} timeAt={timeAt} onSeek={p.onSeek} onPick={pick} {...fold(id)} />),
      () => {
        const items = visibleItems(idx, t0, t1);
        const type = idx.track.items[0]?.type ?? "range";
        // speakers keep their own hue while there are few enough to tell apart; anything denser is merged
        const spans = type === "speaker" && items.length <= DENSE_MIN_ITEMS
          ? items.map((it) => ({ start: it.start, end: itemEnd(it), hue: hueOf(String(it.meta?.speaker ?? it.label ?? it.id)) }))
          : mergeRuns(items, 2 / pps).map((r) => ({ ...r, hue: undefined }));
        const picked = items.filter((it) => (p.entity?.track === idx.track.id && p.entity.id === it.id) || (touchPick?.track === idx.track.id && touchPick.id === it.id));
        return [
          ...spans.map((s, i) => ({ key: `${id}:${i}`, start: s.start, end: s.end, hue: s.hue, className: `fold-mark gm-${type}` })),
          ...picked.map((it) => ({ key: `${id}:${it.id}`, start: it.start, end: itemEnd(it), className: "fold-mark focus" })),
        ];
      });
  }
  const groups = LANE_GROUPS.map((g) => {
    const mine = blocks.filter((b) => b.group === g.id);
    const ids = mine.flatMap((b) => b.ids);
    // a group with a single lane has no header, so nothing folds it but the lane itself
    const header = ids.length > 1;
    return { ...g, blocks: mine, ids, header, folded: header && folds.folded(foldId.group(g.id)) };
  });
  const plan = foldPlan(groups.map((g) => ({ id: g.id, lanes: g.ids })));
  const allFolded = plan.fold.every(folds.folded);
  const animGroup = groups.find((g) => g.ids.includes(foldId.animations));
  const animShown = !folds.folded(foldId.animations) && !animGroup?.folded;

  return (
    <section className="timeline" style={{ height: p.height }} aria-label="Timeline">
      <ResizeGrip height={p.height} onHeight={p.onHeight} />
      <div className="tl-toolbar">
        <span className="tl-title">Timeline</span>
        {p.timelineInfo?.approximate && <span className="chip warn" title="Cut positions are derived from EDL durations, so they may drift from the rendered video.">approximate (from EDL)</span>}
        {warnings.length > 0 && (
          <div className="popover-anchor">
            <button className="chip warn" onClick={() => setWarningsOpen((o) => !o)} aria-expanded={warningsOpen}>
              {warnings.length} warning{warnings.length > 1 ? "s" : ""}
            </button>
            {warningsOpen && <ul className="popover" onMouseLeave={() => setWarningsOpen(false)}>{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
          </div>
        )}
        {!p.timeline && <span className="tl-note">No edit structure for this video. Add a <code>.timeline.json</code> sidecar or an <code>edl.json</code> to see cuts and words here.</span>}
        <div className="spacer" />
        {changes && <NextChange view={changes} time={time} onSeek={p.onSeek} />}
        {animations.length > 0 && (
          <button
            className={`chip tl-toggle${animShown ? " on" : ""}`} aria-pressed={animShown}
            // shown = the lane and its group are both open; showing it opens whichever is folded
            onClick={() => folds.set(animShown ? [foldId.animations] : [foldId.animations, foldId.group(animGroup!.id)], animShown)}
            title={animShown ? "Fold the Animations row" : "Show the Animations row"}
          >Animations</button>
        )}
        <button className="btn small" data-fold-all onClick={() => folds.set(allFolded ? plan.unfold : plan.fold, !allFolded)}>{allFolded ? "Unfold all" : "Fold all"}</button>
        <label className="zoom">
          Zoom
          <input
            type="range" min={0} max={1} step={0.005} value={sliderValue} aria-label="Timeline zoom"
            onChange={(e) => {
              const v = Number(e.target.value);
              const sc = scrollRef.current;
              const rect = sc?.getBoundingClientRect();
              // Zoom around the playhead when it is on screen, otherwise around the middle of the view.
              let anchorX = rect ? rect.left + GUTTER + (rect.width - GUTTER) / 2 : 0;
              if (sc && rect) {
                const headX = GUTTER + time.get() * ppsRef.current - sc.scrollLeft;
                if (headX >= GUTTER && headX <= rect.width) anchorX = rect.left + headX;
              }
              zoomAt(v === 0 ? fit : fit * Math.pow(MAX_PPS / fit, v), anchorX);
            }}
          />
        </label>
        <button className="btn small" onClick={() => setUserPps(null)}>Fit</button>
      </div>

      <div className="tl-scroll" ref={scrollRef}>
        <div className="tl-content" ref={contentRef} style={{ width: contentW }}>
          <Ruler
            duration={duration} pps={pps} t0={t0} t1={t1}
            timeAt={timeAt} onSeek={p.onSeek} onRange={p.onRange} interacting={interacting} time={time}
          />
          {groups.map((g) => (
            <Fragment key={g.id}>
              {g.header && (
                <GroupLane
                  id={g.id} label={g.label} folded={g.folded} onToggle={() => folds.set([foldId.group(g.id)], !g.folded)} gutter={GUTTER} pps={pps}
                  marks={g.folded ? broadestFirst(g.blocks.map((b) => b.marks())) : []} onSeek={(x) => p.onSeek(timeAt(x))}
                />
              )}
              {g.blocks.map((b) => <Fragment key={b.key}>{b.node(g.folded)}</Fragment>)}
            </Fragment>
          ))}
          {p.selection && <SelectionOverlay start={p.selection.start} end={p.selection.end} pps={pps} />}
          <Playhead time={time} pps={pps} />
        </div>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------------ pieces ----

function ResizeGrip({ height, onHeight }: { height: number; onHeight: (h: number) => void }) {
  const start = useRef<{ y: number; h: number } | null>(null);
  return (
    <div
      className="tl-grip" role="separator" aria-orientation="horizontal" aria-label="Resize timeline" tabIndex={0}
      onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); start.current = { y: e.clientY, h: height }; }}
      onPointerMove={(e) => {
        if (start.current) onHeight(clamp(start.current.h + (start.current.y - e.clientY), 120, window.innerHeight * 0.7));
      }}
      onPointerUp={() => { start.current = null; }}
      onKeyDown={(e) => {
        if (e.key === "ArrowUp") onHeight(clamp(height + 24, 120, window.innerHeight * 0.7));
        if (e.key === "ArrowDown") onHeight(clamp(height - 24, 120, window.innerHeight * 0.7));
      }}
    />
  );
}

function Playhead({ time, pps }: { time: TimeStore; pps: number }) {
  const t = useTime(time);
  return <div className="playhead" style={{ left: GUTTER + t * pps }}><span className="playhead-cap" /></div>;
}

function SelectionOverlay({ start, end, pps }: { start: number; end: number | null; pps: number }) {
  const isRange = end != null && end > start;
  return (
    <div
      className={`tl-selection${isRange ? "" : " point"}`}
      style={{ left: GUTTER + start * pps, width: isRange ? (end - start) * pps : 0 }}
    />
  );
}

interface RulerProps {
  duration: number; pps: number; t0: number; t1: number;
  timeAt: (clientX: number) => number;
  onSeek: (t: number) => void;
  onRange: (start: number, end: number) => void;
  interacting: React.MutableRefObject<boolean>;
}

function Ruler({ duration, pps, t0, t1, timeAt, onSeek, onRange, interacting, time }: RulerProps & { time: TimeStore }) {
  const step = tickStep(pps);
  const decimals = step >= 1 ? 0 : Math.abs(step * 10 - Math.round(step * 10)) < 1e-6 ? 1 : 2;
  const ticks: number[] = [];
  const minorStep = step / 5;
  const showMinor = minorStep * pps >= 8;
  const first = Math.floor(t0 / (showMinor ? minorStep : step)) * (showMinor ? minorStep : step);
  for (let t = first; t <= Math.min(t1, duration) + 1e-9; t += showMinor ? minorStep : step) ticks.push(Math.round(t * 1000) / 1000);

  const [drag, setDrag] = useState<{ a: number; b: number } | null>(null);
  const gesture = useRef<{ x: number; a: number; moved: boolean } | null>(null);

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    interacting.current = true;
    gesture.current = { x: e.clientX, a: timeAt(e.clientX), moved: false };
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g) return;
    if (!g.moved && Math.abs(e.clientX - g.x) < DRAG_THRESHOLD_PX) return;
    g.moved = true;
    setDrag({ a: g.a, b: timeAt(e.clientX) });
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    gesture.current = null;
    interacting.current = false;
    setDrag(null);
    if (!g) return;
    const b = timeAt(e.clientX);
    if (g.moved && Math.abs(b - g.a) > 1e-3) onRange(Math.min(g.a, b), Math.max(g.a, b));
    else onSeek(b);
  };

  return (
    <div className="tl-ruler" style={{ height: RULER_H }}>
      <div className="tl-corner">Time</div>
      <div
        className="ruler-track" style={{ left: GUTTER, width: Math.max(duration, 1) * pps }}
        onPointerDown={down} onPointerMove={move} onPointerUp={up}
        title="Click to seek · drag to select a range"
      >
        {ticks.map((t) => {
          const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
          return (
            <span key={t} className={`tick${major ? " major" : ""}`} style={{ left: t * pps }}>
              {major && <span className="tick-label">{formatClock(t, decimals)}</span>}
            </span>
          );
        })}
        {drag && <div className="ruler-drag" style={{ left: Math.min(drag.a, drag.b) * pps, width: Math.abs(drag.b - drag.a) * pps }} />}
      </div>
      {/* the ruler covers what scrolls under it, the lanes' playhead too: it draws its own stretch */}
      <Playhead time={time} pps={pps} />
    </div>
  );
}

interface Fold { folded: boolean; onToggle: () => void }

const CommentsLane = memo(function CommentsLane(p: Fold & {
  comments: Comment[]; pps: number; focusId: string | null; onFocus: (id: string) => void; t0: number; t1: number;
}) {
  const MIN_W_PX = 10;
  const spans = p.comments.map((c) => {
    const { start, end } = spanOf(c);
    return { start, end: Math.max(end, start + MIN_W_PX / p.pps) };
  });
  const { rows, count } = packRows(spans);
  const height = p.folded ? FOLDED_H : Math.min(count, 4) * 16 + 8;
  return (
    <div className={`lane lane-comments${p.folded ? " folded" : ""}`} style={{ height }}>
      <FoldLabel name="Comments" folded={p.folded} onToggle={p.onToggle} />
      <div className="lane-track" style={{ left: GUTTER }}>
        {p.comments.map((c, i) => {
          const { start, end } = spanOf(c);
          if (end < p.t0 || start > p.t1) return null;
          const isRange = end > start;
          return (
            <button
              key={c.id}
              className={`cm st-${c.agent.status}${isResolved(c) ? " resolved" : ""}${isRange ? " range" : " point"}${c.id === p.focusId ? " focus" : ""}`}
              style={{ left: start * p.pps, width: isRange ? (end - start) * p.pps : undefined, top: p.folded ? 3 : 4 + Math.min(rows[i], 3) * 16 }}
              onClick={(e) => { e.stopPropagation(); p.onFocus(c.id); }}
              title={`${isResolved(c) ? "Resolved · " : ""}${c.id} · ${c.category} · ${c.body.slice(0, 80)}`}
              aria-label={`Comment ${c.id}`}
            />
          );
        })}
      </div>
    </div>
  );
});

/** BL-079: one block per animation of the script. Click seeks and starts a comment on it (finger: select, then Comment). */
const AnimationsLane = memo(function AnimationsLane(p: Fold & {
  animations: ScriptAnimation[]; counts: Map<string, number>; pps: number; t0: number; t1: number; fps: number;
  selected: string | null; touchSelected: string | null;
  onPick: (a: ScriptAnimation) => void; onComment: (a: ScriptAnimation) => void;
  timeAt: (clientX: number) => number; onSeek: (t: number) => void;
}) {
  const POINT_W = 22;
  const spans = p.animations.map((a) => ({ start: a.start, end: Math.max(animEnd(a) ?? a.start, a.start + POINT_W / p.pps) }));
  const ROW_CAP = 3;
  const [expanded, setExpanded] = useState(false);
  const { rows, shown, total, hidden } = layoutAnimRows(spans, ROW_CAP, expanded);
  const hiddenSet = new Set(hidden);
  const ROW_H = 24;
  const height = shown * ROW_H + 6;
  const touched = p.animations.find((a) => a.id === p.touchSelected);
  if (p.folded) {
    return (
      <FoldedLane name="Animations" className="lane-animations" gutter={GUTTER} onToggle={p.onToggle} onClick={(x) => p.onSeek(p.timeAt(x))}>
        {p.animations.map((a, i) => (spans[i].end < p.t0 || a.start > p.t1 ? null : (
          <i key={a.id} className={`fold-mark${p.selected === a.id || p.touchSelected === a.id ? " focus" : ""}`} style={{ left: a.start * p.pps, width: Math.max(3, ((animEnd(a) ?? a.start) - a.start) * p.pps) }} />
        )))}
      </FoldedLane>
    );
  }
  return (
    <div className="lane lane-animations" style={{ height }}>
      <FoldLabel name="Animations" folded={false} onToggle={p.onToggle}>
        {touched ? <button className="btn small primary" onClick={() => p.onComment(touched)}>Comment</button> : <span className="lane-count">{p.animations.length}</span>}
        {total > ROW_CAP && (
          <button className="btn small anim-more" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}
            title={expanded ? "Collapse the sub-rows" : `${hidden.length} more overlapping animation${hidden.length === 1 ? "" : "s"}: show all`}
          >{expanded ? "Less" : `+${hidden.length}`}</button>
        )}
      </FoldLabel>
      <div className="lane-track" style={{ left: GUTTER }} onClick={(e) => p.onSeek(p.timeAt(e.clientX))}>
        {p.animations.map((a, i) => {
          const end = animEnd(a);
          if ((end ?? a.start) < p.t0 || a.start > p.t1 || hiddenSet.has(i)) return null;
          const w = Math.max(POINT_W, ((end ?? a.start) - a.start) * p.pps);
          const n = p.counts.get(a.id) ?? 0;
          const sel = p.selected === a.id || p.touchSelected === a.id;
          return (
            <button
              key={a.id}
              className={`block anim k-${knownAnimKind(a.kind)}${end == null ? " point" : ""}${sel ? " selected" : ""}${n ? " has-comments" : ""}`}
              style={{ left: a.start * p.pps, width: w, top: 3 + rows[i] * ROW_H, bottom: "auto", height: ROW_H - 4 }}
              title={`${animTitle(a)} · ${formatSpan(a.start, end, p.fps)}`}
              aria-label={`Animation ${animTitle(a)}${n ? `, ${n} comment${n > 1 ? "s" : ""}` : ""}`}
              data-anim={a.id}
              onClick={(e) => { e.stopPropagation(); p.onPick(a); }}
            >
              <AnimKindIcon kind={knownAnimKind(a.kind)} />
              {w > 40 && <span className="block-label">{a.label}</span>}
              {n > 0 && <span className="anim-badge" aria-hidden>{n}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
});

function WaveformLane({ wave, duration, pps, view, timeAt, onSeek, folded, onToggle }: Fold & {
  wave: Waveform; duration: number; pps: number; view: View;
  timeAt: (clientX: number) => number; onSeek: (t: number) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const height = folded ? FOLDED_H : 40;
  const width = Math.max(0, Math.min(view.width - GUTTER, Math.max(duration, 1) * pps - view.left));

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || width <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = height * dpr;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = getComputedStyle(canvas).getPropertyValue("--wave").trim() || "#5b8cff";
    const perPx = (wave.buckets / Math.max(wave.duration, 1e-6)) / pps; // buckets per pixel
    for (let x = 0; x < width; x++) {
      const b0 = Math.floor(((view.left + x) / pps) * (wave.buckets / Math.max(wave.duration, 1e-6)));
      const b1 = Math.max(b0 + 1, Math.ceil(b0 + perPx));
      let peak = 0;
      for (let b = b0; b < b1 && b < wave.peaks.length; b++) peak = Math.max(peak, wave.peaks[b] ?? 0);
      const h = Math.max(1, peak * (height - 6));
      ctx.fillRect(x, (height - h) / 2, 1, h);
    }
  }, [wave, pps, view.left, width, height]);

  return (
    <div className={`lane lane-wave${folded ? " folded" : ""}`} style={{ height }}>
      <FoldLabel name="Audio" folded={folded} onToggle={onToggle} />
      <div className="lane-track" style={{ left: GUTTER }} onClick={(e) => onSeek(timeAt(e.clientX))}>
        <canvas ref={ref} style={{ left: view.left, width, height }} />
      </div>
    </div>
  );
}

const hueOf = (s: string) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);

interface TrackLaneProps extends Fold {
  idx: IndexedTrack; pps: number; t0: number; t1: number; fps: number; entity: EntityRef | null; touchPick: { track: string; id: string } | null;
  timeAt: (clientX: number) => number;
  onSeek: (t: number) => void;
  onPick: (trackId: string, item: TimelineItem) => void;
}

const TrackLane = memo(function TrackLane({ idx, pps, t0, t1, fps, entity, touchPick, timeAt, onSeek, onPick, folded, onToggle }: TrackLaneProps) {
  const { track } = idx;
  const items = visibleItems(idx, t0, t1);
  const isWords = track.id === "words";
  if (folded) {
    const picked = items.filter((it) => (entity?.track === track.id && entity.id === it.id) || (touchPick?.track === track.id && touchPick.id === it.id));
    const mark = (key: string, start: number, end: number, focus: boolean) => (
      <i key={key} className={`fold-mark${focus ? " focus" : ""}`} style={{ left: start * pps, width: Math.max(2, (end - start) * pps) }} />
    );
    return (
      <FoldedLane name={track.label} className={`lane-${track.id}`} gutter={GUTTER} onToggle={onToggle} onClick={(x) => onSeek(timeAt(x))}>
        {mergeRuns(items, 2 / pps).map((r, i) => mark(`r${i}`, r.start, r.end, false))}
        {picked.map((it) => mark(it.id, it.start, itemEnd(it), true))}
      </FoldedLane>
    );
  }
  // Level of detail: when items are a few pixels apart, draw merged density blocks instead of thousands of buttons.
  const dense = track.kind !== "markers" && items.length > DENSE_MIN_ITEMS && ((t1 - t0) * pps) / items.length < DENSE_PX_PER_ITEM;
  if (dense) {
    const runs = mergeRuns(items, 3 / pps);
    return (
      <div className={`lane lane-${track.id}`} style={{ height: isWords ? 22 : 28 }}>
        <FoldLabel name={track.label} folded={false} onToggle={onToggle}><span className="lane-count">{track.items.length}</span></FoldLabel>
        <div className="lane-track" style={{ left: GUTTER }} onClick={(e) => onSeek(timeAt(e.clientX))} title="Zoom in to pick individual items">
          {runs.map((r, i) => (
            <span key={i} className="block dense" style={{ left: r.start * pps, width: Math.max(2, (r.end - r.start) * pps) }} />
          ))}
        </div>
      </div>
    );
  }
  const height = isWords ? 22 : 28;
  const showWordText = pps >= WORDS_LABEL_MIN_PPS;
  return (
    <div className={`lane lane-${track.id}`} style={{ height }}>
      <FoldLabel name={track.label} folded={false} onToggle={onToggle}><span className="lane-count">{track.items.length}</span></FoldLabel>
      <div className="lane-track" style={{ left: GUTTER }} onClick={(e) => onSeek(timeAt(e.clientX))}>
        {items.map((it) => {
          const selected = (entity?.track === track.id && entity.id === it.id) || (touchPick?.track === track.id && touchPick.id === it.id);
          const tip = `${it.label ?? it.id} · ${formatSpan(it.start, itemEnd(it), fps)}`;
          if (track.kind === "markers") {
            const speakerChange = it.meta?.speakerChange === true;
            return (
              <button
                key={it.id}
                className={`marker type-${it.type}${speakerChange ? " speaker-change" : ""}${selected ? " selected" : ""}`}
                style={{ left: it.start * pps }}
                title={tip}
                onClick={(e) => { e.stopPropagation(); onPick(track.id, it); }}
              >
                {pps >= MARKER_LABEL_MIN_PPS && !isWords && <span className="marker-label">{it.label ?? ""}</span>}
              </button>
            );
          }
          const w = Math.max(2, (itemEnd(it) - it.start) * pps);
          const speaker = it.type === "speaker" ? { "--hue": hueOf(String(it.meta?.speaker ?? it.label ?? it.id)) } : {};
          return (
            <button
              key={it.id}
              className={`block type-${it.type}${selected ? " selected" : ""}`}
              style={{ left: it.start * pps, width: w, ...speaker } as React.CSSProperties}
              title={tip}
              onClick={(e) => { e.stopPropagation(); onPick(track.id, it); }}
            >
              {(!isWords || showWordText) && w > 14 && <span className="block-label">{it.label ?? ""}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
});
