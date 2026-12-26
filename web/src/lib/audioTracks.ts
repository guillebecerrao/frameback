/** BL-174: pure helpers of the audio track lanes of a live version (desktop and phone). */
import type { LiveTrackView } from "@core/api";
import { mergeRuns } from "./virtual";

/** The clips of a track with some part inside `[t0, t1]`: only those are drawn. */
export const clipsIn = (clips: LiveTrackView["clips"], t0: number, t1: number): LiveTrackView["clips"] =>
  clips.filter((c) => c.end > t0 && c.start < t1);

/**
 * What a track's waveform is of: the version, the track and where it sounds. A checkbox changes none of them, so turning a
 * track off and on again never asks for its waveform again.
 */
export const trackWaveKey = (rid: string, track: Pick<LiveTrackView, "id" | "clips">): string =>
  `${rid}/${track.id}/${track.clips.map((c) => `${c.start}-${c.end}`).join(",")}`;

/** Where there is sound: the clips of the tracks that are on, as one set of stretches. */
export const soundRuns = (tracks: readonly Pick<LiveTrackView, "on" | "clips">[]): { start: number; end: number }[] =>
  mergeRuns(tracks.filter((t) => t.on).flatMap((t) => t.clips.map((c) => ({ id: "", type: "clip", ...c }))).sort((a, b) => a.start - b.start), 0);
