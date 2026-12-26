/**
 * BL-174 — the audio tracks of a live version (voice, music...): one lane each on the desktop timeline, one row each under
 * the phone strip. A lane shows where its track has clips and its waveform inside them; a track its checkbox turns off
 * stays, dimmed. Waveforms are fetched near one bucket per pixel and drawn for the window on screen only.
 */
import { memo, useEffect, useRef } from "react";
import type { LiveTrackView, Waveform } from "@core/api";
import { api } from "../api/client";
import type { Folds } from "../hooks/useFolds";
import type { Volumes } from "../hooks/useVolumes";
import { VolumeControl } from "./VolumeControl";
import { FOLDED_H, foldId } from "../lib/lanes";
import { FoldLabel } from "./FoldLabel";
import { clipsIn, trackWaveKey } from "../lib/audioTracks";
import { timeToX, xToTime } from "../lib/mobileTimeline";
import { waveBuckets } from "../lib/multicam";
import { drawWave, useWaves } from "./MulticamLanes";

const WAVE_COLOR = "#8ea6f0";

function useTrackWaves(rid: string, tracks: LiveTrackView[], buckets: number): Map<string, Waveform> {
  const wanted = tracks.filter((t) => t.waveform).map((t) => ({ id: t.id, key: trackWaveKey(rid, t) }));
  return useWaves(wanted, buckets, (id, n) => api.trackWaveform(rid, id, n));
}

// ------------------------------------------------------------------ desktop ----

const LANE_H = 40;

interface DesktopProps {
  rid: string; tracks: LiveTrackView[]; duration: number; pps: number; t0: number; t1: number;
  /** scroll position and width of the timeline viewport (px), and the label gutter */
  viewLeft: number; viewWidth: number; gutter: number;
  timeAt: (clientX: number) => number; onSeek: (t: number) => void;
  folds: Folds;
  volumes: Volumes;
  /** its group is folded: nothing drawn or fetched, the waveforms it has are kept */
  hidden?: boolean;
}

export function DesktopAudioLanes(p: DesktopProps) {
  const { folded, toggle } = p.folds;
  const waves = useTrackWaves(p.rid, p.tracks.filter((t) => !p.hidden && !folded(foldId.audio(t.id))), waveBuckets(p.duration, p.pps));
  const visibleW = Math.max(0, Math.min(p.viewWidth - p.gutter, p.duration * p.pps - p.viewLeft));
  if (p.hidden) return null;
  return (
    <>
      {p.tracks.map((t) => (
        <DesktopLane key={t.id} {...p} track={t} wave={waves.get(t.id) ?? null} visibleW={visibleW} folded={folded(foldId.audio(t.id))} onToggle={() => toggle(foldId.audio(t.id))} />
      ))}
    </>
  );
}

const DesktopLane = memo(function DesktopLane(p: DesktopProps & {
  track: LiveTrackView; wave: Waveform | null; visibleW: number; folded: boolean; onToggle: () => void;
}) {
  const { track } = p;
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!canvas.current || !p.wave || p.visibleW <= 0) return;
    drawWave(canvas.current, p.wave, p.visibleW, LANE_H, p.pps, (x) => (p.viewLeft + x) / p.pps, WAVE_COLOR);
  }, [p.wave, p.visibleW, p.pps, p.viewLeft, p.folded]);
  return (
    <div className={`lane lane-audio${track.on ? "" : " off"}${p.folded ? " folded" : ""}`} style={{ height: p.folded ? FOLDED_H : LANE_H }} data-audio-track={track.id}>
      <FoldLabel name={track.label} title={track.on ? track.label : `${track.label} (off)`} folded={p.folded} onToggle={p.onToggle}>
        {!track.on && <span className="lane-count">off</span>}
        {!p.folded && <VolumeControl track={track} volumes={p.volumes} />}
      </FoldLabel>
      <div className="lane-track at-clips mc-track" style={{ left: p.gutter }} onClick={(e) => p.onSeek(p.timeAt(e.clientX))}>
        {clipsIn(track.clips, p.t0, p.t1).map((c) => <i key={c.start} className="mc-cover" style={{ left: c.start * p.pps, width: Math.max(1, (c.end - c.start) * p.pps) }} />)}
        {p.wave && !p.folded && <canvas ref={canvas} style={{ left: p.viewLeft, width: p.visibleW, height: LANE_H }} aria-hidden />}
      </div>
    </div>
  );
});

// -------------------------------------------------------------------- phone ----

/** tall enough for the volume button of the row under a thumb */
const ROW_H = 40;
const LS_ROW_H = 32;
/** a folded row on the phone keeps room for its name under a finger */
const FOLDED_ROW_H = 20;
const LS_FOLDED_ROW_H = 18;

const rowHeights = (tracks: LiveTrackView[], folds: Folds, landscape?: boolean): number[] =>
  tracks.map((t) => (folds.folded(foldId.audio(t.id)) ? (landscape ? LS_FOLDED_ROW_H : FOLDED_ROW_H) : landscape ? LS_ROW_H : ROW_H));

export const phoneAudioHeight = (tracks: LiveTrackView[], folds: Folds, landscape?: boolean): number =>
  rowHeights(tracks, folds, landscape).reduce((a, b) => a + b, 0);

/** Rows inside the phone strip: same centered playhead and zoom; the strip's own gestures go on working over them. */
export function PhoneAudioRows(p: {
  rid: string; tracks: LiveTrackView[]; duration: number; now: number; pps: number; width: number; landscape?: boolean;
  /** where the first row starts inside the strip (px) */
  top: number;
  folds: Folds;
  volumes: Volumes;
}) {
  const { folded, toggle } = p.folds;
  const waves = useTrackWaves(p.rid, p.tracks.filter((t) => !folded(foldId.audio(t.id))), waveBuckets(p.duration, p.pps, 16_384));
  const heights = rowHeights(p.tracks, p.folds, p.landscape);
  let top = p.top;
  return (
    <>
      {p.tracks.map((t, i) => {
        const at = top;
        top += heights[i];
        return (
          <PhoneRow
            key={t.id} {...p} track={t} top={at} height={heights[i]} wave={waves.get(t.id) ?? null}
            folded={folded(foldId.audio(t.id))} onToggle={() => toggle(foldId.audio(t.id))}
          />
        );
      })}
    </>
  );
}

function PhoneRow(p: {
  track: LiveTrackView; wave: Waveform | null; now: number; pps: number; width: number; top: number; height: number; folded: boolean; onToggle: () => void; volumes: Volumes;
}) {
  const { track, pps, width, height } = p;
  const canvas = useRef<HTMLCanvasElement>(null);
  const center = width / 2;
  useEffect(() => {
    if (!canvas.current || !p.wave) return;
    drawWave(canvas.current, p.wave, width, height, pps, (x) => xToTime(x, p.now, pps, center), WAVE_COLOR);
  }, [p.wave, width, height, pps, p.now, center, p.folded]);
  const half = (center + 40) / pps;
  return (
    <div className={`at-row${track.on ? "" : " off"}${p.folded ? " folded" : ""}`} style={{ top: p.top, height }} data-audio-track={track.id}>
      <div className="at-clips">
        {clipsIn(track.clips, p.now - half, p.now + half).map((c) => (
          <i key={c.start} className="mc-cover" style={{ left: timeToX(c.start, p.now, pps, center), width: Math.max(1, (c.end - c.start) * pps) }} />
        ))}
        {p.wave && !p.folded && <canvas ref={canvas} style={{ left: 0, width, height }} aria-hidden />}
      </div>
      {/* the strip takes every pointer for its drag: the fold button keeps its own */}
      <button
        type="button" className="at-label" aria-expanded={!p.folded} aria-label={`${p.folded ? "Show" : "Fold"} ${track.label}`}
        onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()} onClick={p.onToggle}
      >
        <span className="at-chip">
          <span className="mc-chev" aria-hidden>{p.folded ? "▸" : "▾"}</span>
          <span className="at-name">{track.label}</span>
          {!track.on && <span className="lane-count">off</span>}
        </span>
      </button>
      {!p.folded && <VolumeControl track={track} volumes={p.volumes} phone />}
    </div>
  );
}
