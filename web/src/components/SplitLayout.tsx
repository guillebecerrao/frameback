import { useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { VideoController } from "../hooks/useVideo";
import { useTime } from "../hooks/useVideo";
import {
  LAYOUT_MODES, RATIO_KEY_STEP, RATIO_MAX, RATIO_MIN, nudgeRatio, ratioFromPointer, type LayoutMode,
} from "../lib/layout";
import { formatTimecode } from "../lib/time";
import { CommentIcon, PauseIcon, PlayIcon } from "./icons";

interface Props {
  /** Mode actually drawn (already collapsed for narrow windows). */
  mode: LayoutMode;
  ratio: number;
  onRatio: (r: number) => void;
  onResetRatio: () => void;
  /** Comments are an overlay drawer (< 1100 px with the script on screen). */
  drawer: boolean;
  drawerOpen: boolean;
  onDrawer: (open: boolean) => void;
  video: VideoController;
  fps: number;
  onMode: (m: LayoutMode) => void;
  /** Slots. The player and the comments keep one position in the tree across modes, so they never remount. */
  script: ReactNode;
  player: ReactNode;
  comments: ReactNode;
  commentCount: number;
}

const LABELS: Record<LayoutMode, string> = { video: "Video", split: "Split", script: "Script" };
const KEYS: Record<LayoutMode, string> = { video: "1", split: "2", script: "3" };

/**
 * The main area of the desktop/tablet review: [script] | [video] [comments].
 * Hiding is CSS only: the <video> stays mounted in every mode, so audio and player state survive.
 * Self-contained (it fills whatever box it is given), so a navigation rail can wrap it later.
 */
export function SplitLayout(p: Props) {
  const { mode, ratio } = p;
  const pct = Math.round(ratio * 1000) / 10;
  const style = {
    "--cols-wide": `minmax(0, ${Math.round(ratio * 1000)}fr) 8px minmax(0, ${Math.round((1 - ratio) * 1000)}fr) 392px`,
    "--cols-narrow": `minmax(0, ${Math.round(ratio * 1000)}fr) 8px minmax(0, ${Math.round((1 - ratio) * 1000)}fr)`,
  } as React.CSSProperties;
  return (
    <main className="stage-area">
      <div className="viewbar" role="toolbar" aria-label="Layout">
        <div className="seg" role="group" aria-label="View">
          {LAYOUT_MODES.map((m) => (
            <button key={m} className={m === p.mode ? "on" : ""} aria-pressed={m === p.mode} onClick={() => p.onMode(m)} title={`${LABELS[m]} view (${KEYS[m]})`}>
              {LABELS[m]}
            </button>
          ))}
        </div>
        {p.drawer && mode !== "video" && (
          <button className={`btn small vb-comments${p.drawerOpen ? " on" : ""}`} aria-expanded={p.drawerOpen} onClick={() => p.onDrawer(!p.drawerOpen)} title="Comments panel (P)">
            <CommentIcon /> Comments{p.commentCount > 0 ? ` · ${p.commentCount}` : ""}
          </button>
        )}
      </div>
      <div className={`main${p.drawer && mode !== "video" ? " drawer" : ""}${p.drawerOpen ? " drawer-open" : ""}`} data-mode={mode} style={style}>
        <div className="script-col" hidden={mode === "video"}>
          {mode === "script" && <MiniTransport video={p.video} fps={p.fps} onBack={() => p.onMode("split")} />}
          {mode !== "video" && p.script}
        </div>
        <Divider ratio={ratio} pct={pct} hidden={mode !== "split"} onRatio={p.onRatio} onReset={p.onResetRatio} />
        {p.player}
        {p.comments}
        {p.drawer && p.drawerOpen && mode !== "video" && <button className="drawer-scrim" aria-label="Close comments panel" onClick={() => p.onDrawer(false)} />}
      </div>
    </main>
  );
}

/** Compact transport for script-only mode: the video is hidden but keeps playing. Sticky above the script. */
function MiniTransport({ video, fps, onBack }: { video: VideoController; fps: number; onBack: () => void }) {
  const t = useTime(video.time);
  return (
    <div className="mini-transport" role="group" aria-label="Playback">
      <button className="icon-btn" onClick={video.toggle} aria-label={video.playing ? "Pause" : "Play"}>{video.playing ? <PauseIcon /> : <PlayIcon />}</button>
      <span className="mt-time" aria-label="Current time">{formatTimecode(t, fps)}</span>
      <span className="grow" />
      <button className="btn small" onClick={onBack} title="Back to split view (2)">Show video</button>
    </div>
  );
}

function Divider({ ratio, pct, hidden, onRatio, onReset }: { ratio: number; pct: number; hidden: boolean; onRatio: (r: number) => void; onReset: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  // Ratio = share of the script column inside [script + video]; the comments column is outside that span.
  const spanOf = () => {
    const el = ref.current;
    const left = el?.previousElementSibling?.getBoundingClientRect();
    const right = el?.nextElementSibling?.getBoundingClientRect();
    return left && right ? { left: left.left, width: right.right - left.left } : null;
  };
  const move = (x: number) => {
    const s = spanOf();
    if (s) onRatio(ratioFromPointer(x, s.left, s.width));
  };
  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragging.current = true;
    e.currentTarget.classList.add("dragging");
    e.preventDefault();
  };
  const onUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    dragging.current = false;
    e.currentTarget.classList.remove("dragging");
  };
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const d = e.key === "ArrowLeft" ? -RATIO_KEY_STEP : e.key === "ArrowRight" ? RATIO_KEY_STEP : 0;
    if (e.key === "Home") onRatio(RATIO_MIN);
    else if (e.key === "End") onRatio(RATIO_MAX);
    else if (e.key === "Enter") onReset();
    else if (d) onRatio(nudgeRatio(ratio, d));
    else return;
    e.preventDefault();
    e.stopPropagation(); // arrows must not also step the video
  };
  return (
    <div
      ref={ref}
      className="divider"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize script and video"
      aria-valuemin={RATIO_MIN * 100}
      aria-valuemax={RATIO_MAX * 100}
      aria-valuenow={Math.round(pct)}
      aria-valuetext={`Script ${Math.round(pct)}%`}
      tabIndex={hidden ? -1 : 0}
      hidden={hidden}
      onPointerDown={onDown}
      onPointerMove={(e) => { if (dragging.current) move(e.clientX); }}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onDoubleClick={onReset}
      onKeyDown={onKey}
    />
  );
}
