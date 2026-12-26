import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeWaveform, findBinary, peakWindows, pickVideoStream, probeVideo } from "./probe.js";

const ffmpeg = await findBinary("ffmpeg");
const hasFfmpeg = ffmpeg !== null && (await findBinary("ffprobe")) !== null;

let tmp: string;
let clip: string;
beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-probe-"));
  clip = path.join(tmp, "clip.mp4");
  if (hasFfmpeg) {
    // 2 s, 25 fps, 320x180: one second of tone then one of silence
    execFileSync(ffmpeg!, [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25:duration=2",
      "-f", "lavfi", "-i", "aevalsrc='if(lt(t,1),sin(2*PI*440*t),0)':s=48000:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip,
    ]);
  }
});
afterAll(() => fs.rm(tmp, { recursive: true, force: true }));

describe.skipIf(!hasFfmpeg)("with ffmpeg installed", () => {
  it("probes duration, fps and size", async () => {
    const info = await probeVideo(clip);
    expect(info).toMatchObject({ fps: 25, width: 320, height: 180 });
    expect(info!.duration).toBeGreaterThan(1.9);
    expect(info!.duration).toBeLessThan(2.2);
  });

  it("returns null for a file that is not a video", async () => {
    const junk = path.join(tmp, "junk.mp4");
    await fs.writeFile(junk, "not a video");
    expect(await probeVideo(junk)).toBeNull();
    expect(await computeWaveform(junk, 10)).toBeNull();
  });

  it("computes normalized peaks", async () => {
    const wf = (await computeWaveform(clip, 8))!;
    expect(wf.buckets).toBe(8);
    expect(wf.peaks).toHaveLength(8);
    expect(wf.duration).toBeGreaterThan(1.9);
    expect(Math.max(...wf.peaks)).toBe(1);
    // loud first half, silent second half
    expect(Math.min(...wf.peaks.slice(0, 3))).toBeGreaterThan(0.5);
    expect(Math.max(...wf.peaks.slice(5))).toBeLessThan(0.2);
  });
});

// BL-105: the MP4 carries the cover as an extra video stream with disposition attached_pic: never the video's size/fps
describe("cover art (attached_pic)", () => {
  it("pickVideoStream skips an attached picture wherever it sits (mocked ffprobe output)", () => {
    const art = { width: 1080, height: 1920, avg_frame_rate: "0/0", disposition: { attached_pic: 1 } };
    const main = { width: 1920, height: 1080, avg_frame_rate: "30/1", disposition: { attached_pic: 0 } };
    expect(pickVideoStream([art, main])).toBe(main);
    expect(pickVideoStream([main, art])).toBe(main);
    expect(pickVideoStream([art])).toBeUndefined();
    expect(pickVideoStream([{ width: 1 }])).toEqual({ width: 1 }); // no disposition reported: it is the video
    expect(pickVideoStream(undefined)).toBeUndefined();
  });

  describe.skipIf(!hasFfmpeg)("with ffmpeg installed", () => {
    for (const order of ["video first", "cover art first"] as const) {
      it(`probes the real video, not the cover art (${order})`, async () => {
        const art = path.join(tmp, "art.png");
        execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=90x160", "-frames:v", "1", art]);
        const out = path.join(tmp, `withart-${order.split(" ")[0]}.mp4`);
        const maps = order === "video first" ? ["-map", "0:v", "-map", "1:v"] : ["-map", "1:v", "-map", "0:v"];
        const disp = order === "video first" ? "-disposition:v:1" : "-disposition:v:0";
        execFileSync(ffmpeg!, ["-v", "error", "-y", "-i", clip, "-i", art, ...maps, "-map", "0:a", "-c", "copy", "-c:v:0", order === "video first" ? "copy" : "png", disp, "attached_pic", out]);
        const info = await probeVideo(out);
        expect(info).toMatchObject({ fps: 25, width: 320, height: 180 });
      });
    }
  });
});

describe.skipIf(!hasFfmpeg)("a file read with a forced demuxer", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "fb-demux-"));
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=1", "-c:a", "pcm_s16le", path.join(dir, "other.wav")]);
    // named like audio, but a list that sends ffmpeg to open another file
    await fs.writeFile(path.join(dir, "track.wav"), "ffconcat version 1.0\nfile other.wav\n");
  }, 30_000);
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("is only that format: what its content claims to be is not followed", async () => {
    expect((await peakWindows(path.join(dir, "other.wav"), "wav"))?.length).toBeGreaterThan(0);
    expect(await peakWindows(path.join(dir, "track.wav"), "wav")).toBeNull();
  }, 30_000);
});
