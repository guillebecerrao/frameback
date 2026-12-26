import { describe, expect, it } from "vitest";
import { clipsIn, soundRuns, trackWaveKey } from "./audioTracks";

const clips = [{ start: 0, end: 10 }, { start: 20, end: 30 }, { start: 2000, end: 2880 }];

describe("audio track lanes (UI)", () => {
  it("draws only the clips that reach into the window", () => {
    expect(clipsIn(clips, 5, 25)).toEqual([clips[0], clips[1]]);
    expect(clipsIn(clips, 10, 20)).toEqual([]);
    expect(clipsIn(clips, 2100, 2200)).toEqual([clips[2]]);
  });

  it("does not count a track that is off as sound", () => {
    const voice = { on: true, clips: [{ start: 0, end: 10 }, { start: 20, end: 30 }] };
    const music = { on: true, clips: [{ start: 5, end: 25 }] };
    expect(soundRuns([voice, music])).toEqual([{ start: 0, end: 30 }]);
    expect(soundRuns([voice, { ...music, on: false }])).toEqual([{ start: 0, end: 10 }, { start: 20, end: 30 }]);
  });

  it("keys a waveform by version, track and clips, never by the checkbox", () => {
    const music = { id: "music", label: "Music", on: true, waveform: true, clips };
    const key = trackWaveKey("r1", music);
    const off = { ...music, on: false };
    expect(trackWaveKey("r1", off)).toBe(key);
    expect(trackWaveKey("r2", music)).not.toBe(key);
    expect(trackWaveKey("r1", { ...music, clips: clips.slice(1) })).not.toBe(key);
  });
});
