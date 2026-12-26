import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { Comment, Region } from "@core/schema";
import { SPEEDS, useTime, type VideoController } from "../hooks/useVideo";
import { coversTime } from "../lib/comments";
import {
  containedRect, dragRect, isClick, rectFromPoints, regionStyle, toNormalized, type Box, type Handle, type RectRegion,
} from "../lib/region";
import { formatTimecode, frameIndex } from "../lib/time";
import type { Marks } from "../lib/anchor";
import { attachLive, viewerId } from "../lib/liveSource";
import {
  BackIcon, CommentIcon, ExitFullscreenIcon, ForwardIcon, FullscreenIcon, FrameNextIcon, FramePrevIcon, MuteIcon, PauseIcon, PlayIcon, RegionIcon, VolumeIcon,
} from "./icons";

interface PlayerProps {
  video: VideoController;
  /** "" = the file was removed to free space (EP-009) */
  videoUrl: string;
  /** BL-169 C1: a round version: its HLS playlist (with VIEWER in place of the viewer id) instead of a file */
  live?: string | null;
  fps: number;
  comments: Comment[];
  focusId: string | null;
  region: Region | null;
  regionTool: boolean;
  /** false while the review is not in the `reviewing` state */
  canAnnotate: boolean;
  marks: Marks;
  onRegion: (r: Region | null) => void;
  onToggleRegionTool: () => void;
  onComment: () => void;
  /** phone layout: a slimmer control row (Comment lives in the action bar) */
  compact?: boolean;
  /** a tap on the picture: return true to consume it (the landscape layout uses it to wake or close overlays) */
  onStageTap?: () => boolean;
  /** extra buttons at the end of the compact controls (landscape: comments, send) */
  extraControls?: ReactNode;
  /** phone: the region is placed and still adjustable; these are the actions of the small bar (BL-029 r2) */
  regionBar?: { onComment: () => void; onRedraw: () => void; onCancel: () => void } | null;
}

const HANDLES: Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

export function Player(p: PlayerProps) {
  const { video, fps } = p;
  const stageRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setStage({ w: entry.contentRect.width, h: entry.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // BL-169 C1: a round version plays from its playlist (native HLS, else MSE)
  const videoEl = useRef<HTMLVideoElement | null>(null);
  const [viewer] = useState(viewerId);
  const attach = video.attach;
  const setVideoEl = useCallback((el: HTMLVideoElement | null) => { videoEl.current = el; attach(el); }, [attach]);
  // BL-170: another picture of the same version (a checkbox) goes on from where it was, playing or not
  const resume = useRef<{ at: number; playing: boolean } | null>(null);
  useEffect(() => {
    const el = videoEl.current;
    if (!p.live || !el) return;
    const detach = attachLive(el, p.live.replace("VIEWER", viewer));
    const was = resume.current;
    resume.current = null;
    const restore = () => {
      if (!was) return;
      if (Math.abs(el.currentTime - was.at) > 0.25) el.currentTime = was.at;
      if (was.playing) void el.play()?.catch(() => undefined);
    };
    if (was) {
      el.currentTime = was.at; // before any metadata this is where playback starts
      el.addEventListener("loadedmetadata", restore, { once: true });
    }
    return () => {
      el.removeEventListener("loadedmetadata", restore);
      // not loaded yet (two quick toggles): where it was going still holds
      resume.current = el.readyState > 0 ? { at: el.currentTime, playing: !el.paused } : was;
      detach();
    };
  }, [p.live, viewer]);

  const frame = containedRect(stage.w, stage.h, video.size.w, video.size.h);

  return (
    <section className="player" aria-label="Video player">
      <div className="stage" ref={stageRef}>
        <video
          ref={setVideoEl}
          src={p.live ? undefined : p.videoUrl || undefined}
          className="video"
          preload="auto"
          playsInline
          onClick={() => { if (p.onStageTap?.()) return; if (!p.regionTool) video.toggle(); }}
          onDoubleClick={(e) => e.preventDefault()}
        />
        {!p.videoUrl && !p.live && <p className="freed-hint">Video removed to free up space</p>}
        <FrameLayer {...p} frame={frame} />
        <MarksReadout marks={p.marks} fps={fps} />
        {p.regionBar && <RegionBar {...p.regionBar} region={p.region} />}
        {!video.playing && <div className="stage-hint">{p.regionTool ? "Drag to outline a region · click for a point" : ""}</div>}
      </div>
      <Controls {...p} />
    </section>
  );
}

// ------------------------------------------------------------------ frame layer ----

function FrameLayer(p: PlayerProps & { frame: Box }) {
  const { frame, region, regionTool, canAnnotate } = p;
  const layerRef = useRef<HTMLDivElement>(null);
  const [drawing, setDrawing] = useState<RectRegion | null>(null);
  const gesture = useRef<{ origin: { x: number; y: number } } | null>(null);

  const normalized = (e: { clientX: number; clientY: number }) => {
    const r = layerRef.current!.getBoundingClientRect();
    return toNormalized(e.clientX - r.left, e.clientY - r.top, { x: 0, y: 0, w: r.width, h: r.height });
  };

  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!regionTool || !canAnnotate || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = { origin: normalized(e) };
  };
  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g) return;
    const now = normalized(e);
    setDrawing(isClick(g.origin, now, { x: 0, y: 0, w: frame.w, h: frame.h }) ? null : rectFromPoints(g.origin, now));
  };
  const onUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g) return;
    gesture.current = null;
    const now = normalized(e);
    setDrawing(null);
    const box = { x: 0, y: 0, w: frame.w, h: frame.h };
    p.onRegion(isClick(g.origin, now, box) ? { shape: "point", x: now.x, y: now.y } : rectFromPoints(g.origin, now));
  };

  return (
    <div
      ref={layerRef}
      className={`frame-layer${regionTool && canAnnotate ? " drawing" : ""}`}
      style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={() => { gesture.current = null; setDrawing(null); }}
    >
      <ExistingRegions video={p.video} comments={p.comments} focusId={p.focusId} />
      {drawing && <div className="region-rect live" style={regionStyle(drawing)} />}
      {region && !drawing && <EditableRegion region={region} layerRef={layerRef} onChange={p.onRegion} locked={!canAnnotate} />}
    </div>
  );
}

function ExistingRegions({ video, comments, focusId }: { video: VideoController; comments: Comment[]; focusId: string | null }) {
  const t = useTime(video.time);
  const shown = comments.filter((c) => c.anchor.region && (c.id === focusId || coversTime(c, t)));
  return (
    <>
      {shown.map((c) => {
        const r = c.anchor.region!;
        const cls = `ghost${c.id === focusId ? " focus" : ""}`;
        return r.shape === "rect" ? (
          <div key={c.id} className={`region-rect ${cls}`} style={regionStyle(r)}><span className="ghost-tag">{c.id.slice(2)}</span></div>
        ) : (
          <div key={c.id} className={`region-point ${cls}`} style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%` }}><span className="ghost-tag">{c.id.slice(2)}</span></div>
        );
      })}
    </>
  );
}

/** The draft region with its handles (BL-029); also used on the covers of an image-set review (BL-059). */
export function EditableRegion({ region, layerRef, onChange, locked }: {
  region: Region;
  layerRef: React.RefObject<HTMLDivElement>;
  onChange: (r: Region) => void;
  locked: boolean;
}) {
  const drag = useRef<{ handle: Handle; start: { x: number; y: number }; orig: Region } | null>(null);

  const norm = (e: { clientX: number; clientY: number }) => {
    const r = layerRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  const down = (handle: Handle) => (e: ReactPointerEvent<HTMLElement>) => {
    if (locked || e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { handle, start: norm(e), orig: region };
  };
  const move = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d) return;
    const now = norm(e);
    const dx = now.x - d.start.x, dy = now.y - d.start.y;
    if (d.orig.shape === "rect") onChange(dragRect(d.orig, d.handle, dx, dy));
    else onChange({ shape: "point", x: Math.min(1, Math.max(0, d.orig.x + dx)), y: Math.min(1, Math.max(0, d.orig.y + dy)) });
  };
  const up = () => { drag.current = null; };

  if (region.shape === "point") {
    return (
      <div
        className="region-point draft"
        style={{ left: `${region.x * 100}%`, top: `${region.y * 100}%` }}
        onPointerDown={down("move")} onPointerMove={move} onPointerUp={up}
      />
    );
  }
  return (
    <div className="region-rect draft" style={regionStyle(region)} onPointerDown={down("move")} onPointerMove={move} onPointerUp={up}>
      {!locked && HANDLES.map((h) => (
        <span key={h} className={`handle handle-${h}`} onPointerDown={down(h)} onPointerMove={move} onPointerUp={up} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------- controls ----

function Timecode({ video, fps }: { video: VideoController; fps: number }) {
  const t = useTime(video.time);
  return (
    <div className="timecode" aria-label="Current time">
      <span className="tc-main">{formatTimecode(t, fps)}</span>
      <span className="tc-sub">f{frameIndex(t, fps)}{video.duration ? ` · ${formatTimecode(video.duration, fps)}` : ""}</span>
    </div>
  );
}

function CompactControls(p: PlayerProps) {
  const { video, fps } = p;
  const cycleRate = () => video.setRate(SPEEDS[(SPEEDS.indexOf(video.rate as (typeof SPEEDS)[number]) + 1) % SPEEDS.length]);
  return (
    <div className="controls compact">
      <div className="ctl-group">
        <button className="icon-btn" onClick={() => video.nudge(-1)} aria-label="Back 1 second"><BackIcon /></button>
        <button className="icon-btn play" onClick={video.toggle} aria-label={video.playing ? "Pause" : "Play"}>
          {video.playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <button className="icon-btn" onClick={() => video.nudge(1)} aria-label="Forward 1 second"><ForwardIcon /></button>
      </div>
      <Timecode video={video} fps={fps} />
      <div className="spacer" />
      <button className="icon-btn rate" onClick={cycleRate} aria-label={`Playback speed ${video.rate}×`}>{video.rate}×</button>
      <button className="icon-btn" onClick={video.toggleMute} aria-label={video.muted ? "Unmute" : "Mute"}>
        {video.muted ? <MuteIcon /> : <VolumeIcon />}
      </button>
      <button
        className={`icon-btn region${p.regionTool ? " on" : ""}`}
        onClick={p.onToggleRegionTool}
        disabled={!p.canAnnotate}
        aria-pressed={p.regionTool}
        aria-label="Draw a region on the frame"
      >
        <RegionIcon />
      </button>
      <FullscreenButton />
      {p.extraControls}
    </div>
  );
}

/** Fullscreen of the player container (video + region layers + progress), not of the <video>, so the overlays survive. */
function FullscreenButton() {
  const doc = document as Document & { webkitFullscreenEnabled?: boolean; webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void };
  const [active, setActive] = useState(false);
  useEffect(() => {
    const sync = () => setActive(!!(document.fullscreenElement ?? doc.webkitFullscreenElement));
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    return () => { document.removeEventListener("fullscreenchange", sync); document.removeEventListener("webkitfullscreenchange", sync); };
  }, []);
  // iPhone Safari has no element fullscreen: the landscape layout already fills the screen there.
  if (!(document.fullscreenEnabled || doc.webkitFullscreenEnabled)) return null;
  const toggle = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (document.fullscreenElement ?? doc.webkitFullscreenElement) { if (document.exitFullscreen) void document.exitFullscreen();
      else doc.webkitExitFullscreen?.();
      return; }
    const box = (e.currentTarget.closest(".m-main") ?? e.currentTarget.closest(".player")) as (HTMLElement & { webkitRequestFullscreen?: () => void }) | null;
    if (box?.requestFullscreen) void box.requestFullscreen();
    else box?.webkitRequestFullscreen?.();
  };
  return (
    <button className="icon-btn fs" onClick={toggle} aria-pressed={active} aria-label={active ? "Exit full screen" : "Full screen"}>
      {active ? <ExitFullscreenIcon /> : <FullscreenIcon />}
    </button>
  );
}

function Controls(p: PlayerProps) {
  const { video, fps } = p;
  if (p.compact) return <CompactControls {...p} />;
  return (
    <div className="controls">
      <div className="ctl-group">
        <button className="icon-btn" onClick={() => video.nudge(-1)} title="Back 1 s (Shift+←)" aria-label="Back 1 second"><BackIcon /></button>
        <button className="icon-btn" onClick={() => video.step(-1)} title="Previous frame (←)" aria-label="Previous frame"><FramePrevIcon /></button>
        <button className="icon-btn play" onClick={video.toggle} title="Play / pause (Space, K)" aria-label={video.playing ? "Pause" : "Play"}>
          {video.playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <button className="icon-btn" onClick={() => video.step(1)} title="Next frame (→)" aria-label="Next frame"><FrameNextIcon /></button>
        <button className="icon-btn" onClick={() => video.nudge(1)} title="Forward 1 s (Shift+→)" aria-label="Forward 1 second"><ForwardIcon /></button>
      </div>

      <Timecode video={video} fps={fps} />

      <div className="seg" role="group" aria-label="Playback speed">
        {SPEEDS.map((s) => (
          <button key={s} className={video.rate === s ? "on" : ""} onClick={() => video.setRate(s)} aria-pressed={video.rate === s}>{s}×</button>
        ))}
      </div>
      <button className="icon-btn" onClick={video.toggleMute} title="Mute (M)" aria-label={video.muted ? "Unmute" : "Mute"}>
        {video.muted ? <MuteIcon /> : <VolumeIcon />}
      </button>

      <div className="spacer" />

      <button
        className={`btn${p.regionTool ? " on" : ""}`}
        onClick={p.onToggleRegionTool}
        disabled={!p.canAnnotate}
        aria-pressed={p.regionTool}
        title="Draw a region on the frame (R)"
      >
        <RegionIcon /> Region <kbd>R</kbd>
      </button>
      <button className="btn primary" onClick={p.onComment} disabled={!p.canAnnotate} title="Comment at the playhead (C)">
        <CommentIcon /> Comment <kbd>C</kbd>
      </button>
    </div>
  );
}

/** Comment / Redraw / Cancel while a region is being placed; sits on the side of the frame away from the region. */
function RegionBar({ region, onComment, onRedraw, onCancel }: { region: Region | null; onComment: () => void; onRedraw: () => void; onCancel: () => void }) {
  const above = region ? region.y : 1;
  const below = region ? 1 - (region.shape === "rect" ? region.y + region.h : region.y) : 1;
  return (
    <div className={`region-bar ${above > below ? "top" : "bottom"}`} role="toolbar" aria-label="Region">
      <button className="btn primary" onClick={onComment}>Comment</button>
      <button className="btn" onClick={onRedraw}>Redraw</button>
      <button className="btn" onClick={onCancel}>Cancel</button>
    </div>
  );
}

function MarksReadout({ marks, fps }: { marks: Marks; fps: number }) {
  if (marks.in == null && marks.out == null) return null;
  return (
    <div className="marks" title="In / out (I, O · X clears)" role="status">
      <span>In {marks.in != null ? formatTimecode(marks.in, fps) : "—"}</span>
      <span>Out {marks.out != null ? formatTimecode(marks.out, fps) : "—"}</span>
    </div>
  );
}
