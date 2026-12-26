/**
 * BL-126 — "Reels" lane of a long video: which stretches its reels already use, with a way into each one and back to the
 * same moment. Only inside the project frame (owner / local): the server refuses a reviewer, who never asks for it.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { ReelUse } from "@core/api";
import type { Timeline } from "@core/schema";
import { api } from "../api/client";
import { useTime, type TimeStore } from "../hooks/useVideo";
import { useToasts } from "../hooks/useToasts";
import { timeToX, xToTime } from "../lib/mobileTimeline";
import {
  hasSourceTimes, leavingAt, longHref, reelHref, reelHue, reelName, reelNumber, reelRuns, reelStatus, reelStatusText, returnTo,
  startAt, versionText, type ReelRun,
} from "../lib/reelUsage";
import { navigate, onLinkClick, useLocation } from "../lib/routes";
import { formatClock } from "../lib/time";
import { isCoarsePointer } from "../lib/touch";
import { useFrame } from "./AppShell";
import { FoldedLane, FoldLabel } from "./FoldLabel";

/** New versions of a reel show up without reloading the page. */
const REFRESH_MS = 30_000;
const NONE: ReelUse[] = [];

/** The reels that use this video; empty when it is not a long video, has no source times, or outside the project frame. */
export function useReelUsage(rid: string | undefined, timeline: Timeline | null): ReelUse[] {
  const inProject = !!useFrame()?.project;
  const ask = useMemo(() => hasSourceTimes(timeline), [timeline]) && inProject;
  const [uses, setUses] = useState(NONE);
  useEffect(() => {
    setUses(NONE);
    if (!rid || !ask) return;
    let cancelled = false;
    const load = () => {
      if (document.visibilityState !== "visible") return;
      api.reelUsage(rid).then(
        (v) => { if (!cancelled) setUses((old) => (JSON.stringify(old) === JSON.stringify(v.uses) ? old : v.uses)); },
        () => { /* optional lane: the next refresh tries again */ },
      );
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    document.addEventListener("visibilitychange", load);
    return () => { cancelled = true; clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [rid, ask]);
  return uses;
}

/** Opens a reel's review (registering it when it never was) and leaves the moment to come back to in both URLs. */
function useOpenReel(rid: string, time: TimeStore) {
  const frame = useFrame();
  const toasts = useToasts();
  const busy = useRef(false);
  return async (run: ReelRun) => {
    const project = frame?.project?.path;
    if (!project || busy.current) return;
    busy.current = true;
    try {
      const reel = run.use.rid ?? (await api.openReview({ path: project, file: run.use.file })).rid;
      const from = { rid, piece: frame.piece, time: leavingAt(time.get(), run) };
      navigate(longHref(project, from), { replace: true }); // the browser's Back lands on the same moment too
      navigate(reelHref(project, run.use.piece, reel, from));
    } catch (e) {
      toasts.error(e);
    } finally {
      busy.current = false;
    }
  };
}

const runKey = (r: ReelRun) => `${r.use.piece}@${r.start}`;
const runTimes = (r: ReelRun) => `${formatClock(r.start)} – ${formatClock(r.end)}${r.count > 1 ? ` · ${r.count} cuts` : ""}`;
const runLabel = (r: ReelRun) => [reelName(r.use), versionText(r.use.version), reelStatusText(r.use), runTimes(r)].filter(Boolean).join(", ");

function ReelFacts({ run }: { run: ReelRun }) {
  return (
    <span className="reel-facts">
      <strong>{reelName(run.use)}</strong>
      <span>{versionText(run.use.version)} <span className={`review-chip review-chip--${reelStatus(run.use)}`}>{reelStatusText(run.use)}</span></span>
      <span className="muted">{runTimes(run)}</span>
    </span>
  );
}

function ReelBlock({ run, hue, pps, minW, rowH, from, selected, ...on }: {
  run: ReelRun; hue: number; pps: number; minW: number; rowH: number; selected: boolean;
  /** first time on screen: the label of a block that starts before it stays in view */
  from: number;
  onClick: (el: HTMLElement) => void; onShow?: (el: HTMLElement) => void; onHide?: () => void;
}) {
  const w = Math.max(minW, (run.end - run.start) * pps);
  const narrow = w < 48; // only the number of `reel-12-slug` fits
  const hidden = Math.min(Math.max(0, (from - run.start) * pps), Math.max(0, w - 60));
  return (
    <button
      className={`reel-block${run.use.isFinal ? " final" : ""}${narrow ? " narrow" : ""}${selected ? " selected" : ""}`} data-reel={run.use.piece}
      style={{ left: run.start * pps, width: w, top: 3 + run.row * rowH, height: rowH - 3, ...(narrow ? {} : { paddingLeft: 4 + hidden }), "--hue": hue } as CSSProperties}
      aria-label={`Reel ${runLabel(run)}`}
      onClick={(e) => { e.stopPropagation(); on.onClick(e.currentTarget); }}
      onPointerEnter={(e) => { if (e.pointerType === "mouse") on.onShow?.(e.currentTarget); }}
      onPointerLeave={(e) => { if (e.pointerType === "mouse") on.onHide?.(); }}
      onFocus={(e) => { if (e.currentTarget.matches(":focus-visible")) on.onShow?.(e.currentTarget); }}
      onBlur={() => on.onHide?.()}
    >{narrow ? reelNumber(run.use.piece) : reelName(run.use)}</button>
  );
}

// ------------------------------------------------------------------ desktop ----

const ROW_H = 22;
const MIN_W = 18;

export function DesktopReelsLane(p: {
  rid: string; uses: ReelUse[]; time: TimeStore; pps: number; t0: number; t1: number; gutter: number;
  /** scroll position of the timeline (px) */
  viewLeft: number;
  timeAt: (clientX: number) => number; onSeek: (t: number) => void;
  folded: boolean; onToggle: () => void;
}) {
  const { runs, rows } = useMemo(() => reelRuns(p.uses, p.pps, MIN_W), [p.uses, p.pps]);
  const open = useOpenReel(p.rid, p.time);
  /** the block under the mouse (or tapped, on a touch screen: `pinned`, with its Open button) */
  const [card, setCard] = useState<{ run: ReelRun; x: number; y: number; pinned: boolean } | null>(null);
  useEffect(() => setCard(null), [p.t0, p.pps, p.uses, p.folded]); // the block moved away from under its card
  useEffect(() => {
    if (!card?.pinned) return;
    const close = (e: PointerEvent) => { if (!(e.target as HTMLElement).closest?.(".reel-card, .reel-block")) setCard(null); };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [card?.pinned]);
  const show = (run: ReelRun, pinned: boolean) => (el: HTMLElement) => {
    const b = el.getBoundingClientRect();
    setCard({ run, pinned, x: Math.min(Math.max(8, b.left), window.innerWidth - 288), y: window.innerHeight - b.top + 6 });
  };
  const onScreen = runs.filter((r) => Math.max(r.end, r.start + MIN_W / p.pps) >= p.t0 && r.start <= p.t1);
  if (p.folded) {
    return (
      <FoldedLane name="Reels" className="lane-reels" gutter={p.gutter} onToggle={p.onToggle} onClick={(x) => p.onSeek(p.timeAt(x))}>
        {onScreen.map((r) => <i key={runKey(r)} className="fold-mark" style={{ left: r.start * p.pps, width: Math.max(3, (r.end - r.start) * p.pps), "--hue": reelHue(p.uses, r.use.piece) } as CSSProperties} />)}
      </FoldedLane>
    );
  }
  return (
    <div className="lane lane-reels" style={{ height: rows * ROW_H + 5 }} data-reels>
      <FoldLabel name="Reels" title="Stretches of this video already used in reels" folded={false} onToggle={p.onToggle}><span className="lane-count">{p.uses.length}</span></FoldLabel>
      <div className="lane-track" style={{ left: p.gutter }} onClick={(e) => p.onSeek(p.timeAt(e.clientX))}>
        {onScreen.map((r) => (
          <ReelBlock
            key={runKey(r)} run={r} hue={reelHue(p.uses, r.use.piece)} pps={p.pps} minW={MIN_W} rowH={ROW_H} from={p.viewLeft / p.pps} selected={!!card && card.run.use.piece === r.use.piece}
            onClick={(el) => (isCoarsePointer() ? show(r, true)(el) : void open(r))}
            onShow={show(r, false)} onHide={() => setCard((c) => (c?.pinned ? c : null))}
          />
        ))}
      </div>
      {card && createPortal(
        <div className={`reel-card${card.pinned ? " pinned" : ""}`} role={card.pinned ? "group" : "tooltip"} style={{ left: card.x, bottom: card.y }}>
          <ReelFacts run={card.run} />
          {card.pinned ? <button className="btn primary" onClick={() => void open(card.run)}>Open review</button> : <span className="muted">Click to open its review</span>}
        </div>,
        document.body,
      )}
    </div>
  );
}

// -------------------------------------------------------------------- phone ----

const PHONE_ROW_H = 30;
const PHONE_MIN_W = 28;

/** Under the strip, same centered playhead and zoom: tap a block to see its reel, then Open. */
export function PhoneReelsLane(p: { rid: string; uses: ReelUse[]; time: TimeStore; pps: number; width: number; duration: number; onSeek: (t: number) => void }) {
  const { runs, rows } = useMemo(() => reelRuns(p.uses, p.pps, PHONE_MIN_W), [p.uses, p.pps]);
  const now = useTime(p.time);
  const open = useOpenReel(p.rid, p.time);
  const [picked, setPicked] = useState<ReelRun | null>(null);
  useEffect(() => setPicked(null), [p.uses]);
  const center = p.width / 2;
  const t0 = now - center / p.pps, t1 = now + center / p.pps;
  const visible = runs.filter((r) => Math.max(r.end, r.start + PHONE_MIN_W / p.pps) >= t0 && r.start <= t1);
  // the window holds a small part of a long video: say where the nearest reel is instead of showing an empty row
  const ordered = visible.length ? [] : [...runs].sort((a, b) => a.start - b.start);
  const near = ordered.find((r) => r.start > now) ?? ordered[ordered.length - 1];
  return (
    <div className="reels-phone" data-reels role="group" aria-label="Reels made from this video">
      {picked ? (
        <div className="reels-pick" role="status">
          <ReelFacts run={picked} />
          <button className="btn primary" onClick={() => void open(picked)}>Open review</button>
        </div>
      ) : <div className="reels-phead">Reels <span className="lane-count">{p.uses.length}</span></div>}
      <div
        className="reels-pbody" style={{ height: rows * PHONE_ROW_H + 4 }}
        onClick={(e) => p.onSeek(Math.min(p.duration, Math.max(0, xToTime(e.clientX - e.currentTarget.getBoundingClientRect().left, p.time.get(), p.pps, center))))}
      >
        <div className="mc-pcontent" style={{ height: "100%", transform: `translate3d(${timeToX(0, now, p.pps, center)}px,0,0)` }}>
          {visible.map((r) => (
            <ReelBlock
              key={runKey(r)} run={r} hue={reelHue(p.uses, r.use.piece)} pps={p.pps} minW={PHONE_MIN_W} rowH={PHONE_ROW_H} from={t0}
              selected={picked?.use.piece === r.use.piece} onClick={() => setPicked(r)}
            />
          ))}
        </div>
        {near && (
          <button className="reels-near" onClick={(e) => { e.stopPropagation(); p.onSeek(near.start); }}>
            {near.start > now ? "Next" : "Last"}: {reelName(near.use)} · {formatClock(near.start)}
          </button>
        )}
        <i className="mc-phead-line" aria-hidden />
      </div>
    </div>
  );
}

/** The used stretches on the phone's mini-map of the whole video. */
export function ReelMarks({ uses, duration }: { uses: ReelUse[]; duration: number }) {
  if (!(duration > 0)) return null;
  return (
    <>
      {uses.flatMap((u) => u.stretches.map((s) => (
        <i
          key={`${u.piece}@${s.start}`} className="mm-reel" aria-hidden
          style={{ left: `${(s.start / duration) * 100}%`, width: `${((s.end - s.start) / duration) * 100}%`, "--hue": reelHue(uses, u.piece) } as CSSProperties}
        />
      )))}
    </>
  );
}

// ------------------------------------------------------------- there and back ----

/** On a reel opened from the lane: back to the long video, at the moment it was opened from. */
export function ReturnToLong({ rid }: { rid: string }) {
  const frame = useFrame();
  const loc = useLocation();
  const from = useMemo(() => returnTo(new URL(loc, location.origin).search), [loc]);
  if (!frame?.project || !from || from.rid === rid) return null;
  const href = longHref(frame.project.path, from);
  const label = frame.pieces.find((x) => x.id === from.piece)?.label ?? from.piece ?? "the long video";
  return (
    <div className="return-long">
      <a href={href} onClick={(e) => onLinkClick(e, href)}><span aria-hidden>←</span> Back to {label} at {formatClock(from.time)}</a>
    </div>
  );
}

/** Opens the review at `?t=` (seconds), once, when the video can be seeked. */
export function useStartAt(ready: boolean, seek: (t: number) => void) {
  const pending = useRef(startAt(location.search));
  useEffect(() => {
    if (!ready || pending.current == null) return;
    const t = pending.current;
    pending.current = null;
    seek(t);
  }, [ready, seek]);
}
