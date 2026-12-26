/** BL-174: the audio tracks of a live version: manifest, the sum per window, the checkbox, the waveform and the render. */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findBinary } from "../core/probe.js";
import { readEvents, readVolumesState, volumeValues } from "../core/store.js";
import { deliverFullRenderAt } from "./finals.js";
import { startServer, type RunningServer } from "./index.js";
import { amplitude, gainAt, planAudio } from "./live-audio.js";
import { buildArgs, canDropPackets, graphFileFlag, montageOfRound, parseManifest, withOptions, withVolumes, type LiveRound } from "./live.js";

const ffmpeg = await findBinary("ffmpeg");
const STEM = "topic_talk_yt_16x9";
const RATE = 48_000;

/** The first decode time of each track of a fragmented MP4, in seconds. */
function tfdt(mp4: Buffer): { video: number; audio: number } {
  const scales: number[] = [];
  const out: number[] = [];
  let track = 0;
  const walk = (from: number, to: number) => {
    for (let at = from, size = 0; at + 8 <= to; at += size) {
      size = mp4.readUInt32BE(at);
      if (size < 8) return;
      const type = mp4.toString("latin1", at + 4, at + 8), body = at + 8;
      if (type === "mdhd") scales.push(mp4.readUInt32BE(body + (mp4[body] === 1 ? 20 : 12)));
      if (type === "tfhd") track = mp4.readUInt32BE(body + 4);
      if (type === "tfdt") out[track - 1] ??= (mp4[body] === 1 ? Number(mp4.readBigUInt64BE(body + 4)) : mp4.readUInt32BE(body + 4)) / scales[track - 1]!;
      if (["moov", "trak", "mdia", "moof", "traf"].includes(type)) walk(body, at + size);
    }
  };
  walk(0, mp4.length);
  return { video: out[0]!, audio: out[1]! };
}

// `noise=drop` (BL-178) is what lets runs meet without overlapping; it does not work in ffmpeg 5.1 (Debian bookworm). The
// tests of that seamless join are skipped there, and the engine remuxes and composes its older way.
const says = (...args: string[]) => (ffmpeg ? execFileSync(ffmpeg, ["-hide_banner", ...args], { encoding: "utf8" }) : "");
const graphFlag = graphFileFlag(says("-version"));
const canDrop = canDropPackets(says("-version"), says("-h", "bsf=noise"));

describe.skipIf(!ffmpeg || process.platform === "win32")("audio tracks of a live version", () => {
  let tmp: string;
  let proj: string;
  let dir: string;
  let srv: RunningServer;
  let pcmRuns = 0;

  const video = { kind: "video", source: "a", start: 0, end: 12, srcStart: 0, box: [0, 0, 160, 90] };
  // the voice jumps around its file; the music ducks and fades across the window joins
  const voice = { id: "voice", label: "Voice", path: "voice.wav", clips: [{ start: 0, end: 4.5, srcStart: 1 }, { start: 4.5, end: 7.25, srcStart: 6.3 }, { start: 7.25, end: 12, srcStart: 0.2 }] };
  const music = { id: "music", label: "Music", path: "music.m4a", group: "music", clips: [{ start: 0.5, end: 12, srcStart: 2.5 }], gain: [[0.5, -60], [3, -12], [4.6, -12], [5.4, -24], [11, -24], [12, -60]] };
  const manifest = (extra: Record<string, unknown> = {}) => ({
    version: 1, duration: 12, fps: 10, size: [160, 90], sources: { a: { path: "cam.mp4" } }, layers: [video],
    audio: [voice, music], options: [{ id: "music", label: "Music", groups: ["music"], default: true }], ...extra,
  });
  const parse = (extra: Record<string, unknown> = {}) => parseManifest(manifest(extra), dir);

  /** The sum of the window [first, last) of the real command, as PCM instead of AAC. */
  async function pcm(round: LiveRound, first: number, last: number): Promise<Float32Array> {
    // without dropping packets the window is encoded as it is: its sum is exactly [first, last)
    const args = buildArgs(round, first, last, tmp, { encoder: "libx264", dropPackets: false });
    const out = path.join(tmp, `pcm-${pcmRuns++}.f32`);
    const at = args.indexOf("-filter_complex");
    // in a file, like the engine does with a long one: Linux takes 128 KB per argument
    const graph = path.join(tmp, "graph.txt");
    await fs.writeFile(graph, args[at + 1]);
    const head = [...args.slice(0, at), graphFlag, graph];
    execFileSync(ffmpeg!, [...head, "-map", "[vout]", "-f", "null", "-", "-map", "[aout]", "-f", "f32le", "-c:a", "pcm_f32le", out]);
    const buf = await fs.readFile(out);
    await fs.rm(out);
    return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  }
  const worst = (a: Float32Array, b: Float32Array) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);
  const peak = (x: Float32Array, from: number, to: number) => x.subarray(Math.round(from * RATE) * 2, Math.round(to * RATE) * 2).reduce((m, v) => Math.max(m, Math.abs(v)), 0);

  beforeAll(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-audio-")));
    proj = path.join(tmp, "proj");
    dir = path.join(proj, `${STEM}_v01.round`);
    await fs.mkdir(dir, { recursive: true });
    const run = (...a: string[]) => execFileSync(ffmpeg!, ["-v", "error", "-y", ...a]);
    run("-f", "lavfi", "-i", "color=c=blue:s=160x90:r=10:d=12", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, "cam.mp4"));
    // 44.1 kHz mono and 48 kHz AAC stereo: the two ways a window has to resample and seek
    run("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=14", "-c:a", "pcm_s16le", path.join(dir, "voice.wav"));
    run("-f", "lavfi", "-i", "anoisesrc=r=48000:d=14:a=0.2:seed=7:color=pink", "-ac", "2", "-c:a", "pcm_s16le", path.join(dir, "noise.wav"));
    // without noise substitution: the decoder would invent different noise for the same packets
    run("-i", path.join(dir, "noise.wav"), "-c:a", "aac", "-aac_pns", "0", "-b:a", "160k", path.join(dir, "noise.m4a"));
    run("-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=15", "-ac", "2", "-c:a", "aac", "-b:a", "128k", path.join(dir, "music.m4a"));
    await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest()));
    srv = await startServer({ port: 0, serveWeb: false, root: tmp, liveTrial: true });
  }, 60_000);
  afterAll(async () => {
    await srv?.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("reads the list, and refuses what is out of the rules", async () => {
    const round = await parse({ master: -2 });
    expect(round.audio).toBeNull();
    expect(round.master).toBe(-2);
    expect(round.tracks!.map((t) => [t.id, t.group, t.clips.length, t.gain.length])).toEqual([["voice", undefined, 3, 0], ["music", "music", 1, 6]]);
    const clips = (n: number) => Array.from({ length: n }, (_, i) => ({ start: i * 0.01, end: i * 0.01 + 0.005, srcStart: 0 }));
    await fs.symlink(path.join(tmp, "outside.wav"), path.join(dir, "link.wav")).catch(() => undefined);
    await fs.copyFile(path.join(dir, "voice.wav"), path.join(tmp, "outside.wav"));
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ audio: [] }, /1 to 8 tracks/],
      [{ audio: Array.from({ length: 9 }, (_, i) => ({ ...voice, id: `t${i}` })) }, /1 to 8 tracks/],
      [{ audio: [voice, { ...music, id: "voice" }] }, /unique/],
      [{ audio: [{ ...voice, id: "a b" }, music] }, /id is required/],
      [{ audio: [{ ...voice, label: "" }, music] }, /label/],
      [{ audio: [{ ...voice, label: "x".repeat(81) }, music] }, /label/],
      [{ audio: [{ ...voice, path: "../outside.wav" }, music] }, /audio\[0\]/],
      [{ audio: [{ ...voice, path: path.join(tmp, "outside.wav") }, music] }, /audio\[0\]/],
      [{ audio: [{ ...voice, path: "link.wav" }, music] }, /audio\[0\]/],
      [{ audio: [{ ...voice, path: "cam.mkv" }, music] }, /audio\[0\]/],
      [{ audio: [{ ...voice, clips: [{ start: 0, end: 5, srcStart: 0 }, { start: 4, end: 6, srcStart: 0 }] }, music] }, /overlap/],
      [{ audio: [{ ...voice, clips: [{ start: 2, end: 2, srcStart: 0 }] }, music] }, /start < end/],
      [{ audio: [{ ...voice, clips: [{ start: 0, end: 2, srcStart: -1 }] }, music] }, /srcStart/],
      [{ audio: [{ ...voice, clips: clips(501) }, music] }, /at most 500 audio clips/],
      [{ audio: [voice, { ...music, gain: Array.from({ length: 5001 }, (_, i) => [i / 1000, 0]) }] }, /at most 5000 gain keys/],
      [{ audio: [voice, { ...music, gain: [[2, 0], [2, -3]] }] }, /strictly forward/],
      [{ audio: [voice, { ...music, gain: [[2, 13]] }] }, /dB from -60 to 12/],
      [{ audio: [voice, { ...music, gain: [[2, -61]] }] }, /dB from -60 to 12/],
      [{ master: -61 }, /master/],
      [{ audio: [voice, { ...music, group: "other" }] }, /no layer or track carries/],
    ];
    for (const [extra, why] of bad) await expect(parse(extra), JSON.stringify(extra).slice(0, 200)).rejects.toThrow(why);
    await fs.rm(path.join(dir, "link.wav"));
    // ids every object inherits are ids like any other
    const inherited = await parse({ audio: [{ ...voice, id: "constructor", group: "toString" }], options: [{ id: "toString", label: "T", groups: ["toString"], default: true }] });
    expect(withOptions(inherited, {}).tracks).toHaveLength(1);
    expect(withOptions(inherited, { toString: false }).tracks).toHaveLength(0);
  });

  it("sums a single mixed audio like one track, without listing it", async () => {
    const round = await parse({ audio: { path: "voice.wav", start: 1 }, options: undefined });
    expect(round.tracks).toBeUndefined();
    expect("master" in round).toBe(false);
    const got = await pcm(round, 0, 12);
    const track = await pcm(await parse({ audio: [{ ...voice, clips: [{ start: 1, end: 12, srcStart: 0 }] }], options: undefined }), 0, 12);
    expect(worst(got, track)).toBe(0);
    expect(peak(got, 0, 0.99)).toBe(0);
    expect(peak(got, 1, 1.1)).toBeGreaterThan(0.05);
    // the level of the file itself, on both channels
    expect(peak(got, 2, 3) / 0.125).toBeCloseTo(1, 2);
    expect((await parse({ audio: { path: "voice.wav" }, master: -3, options: undefined })).warnings.join()).toContain("master");
  });

  it("plays a mono source on both channels at its own level, like the same sound in stereo", async () => {
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-i", path.join(dir, "voice.wav"), "-af", "pan=stereo|c0=c0|c1=c0", path.join(dir, "twin.wav")]);
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-i", path.join(dir, "voice.wav"), "-af", "pan=5.1|FL=c0|FR=c0|FC=c0", path.join(dir, "six.wav")]);
    const as = async (audio: unknown) => pcm(await parse({ audio, options: undefined }), 0, 4);
    const track = (file: string) => [{ ...voice, path: file, clips: [{ start: 0, end: 4, srcStart: 1 }] }];
    const [mono, stereo] = [await as(track("voice.wav")), await as(track("twin.wav"))];
    expect(worst(mono, stereo)).toBeLessThan(1e-4);
    expect(worst(await as({ path: "voice.wav" }), await as({ path: "twin.wav" }))).toBeLessThan(1e-4);
    // more channels: ffmpeg's standard downmix (front left plus 0.707 of the centre, scaled)
    const six = await as(track("six.wav"));
    expect(six.every((v, i) => i % 2 === 1 || Math.abs(v - six[i + 1]!) < 1e-6)).toBe(true);
    expect(peak(six, 1, 2)).toBeGreaterThan(0.05);
  }, 60_000);

  it("keeps the audio out of the montage and in the fingerprint", async () => {
    const round = await parse();
    const other = await parse({ audio: [voice, { ...music, gain: [[0, -6]] }], master: -3 });
    expect(other.fp).not.toBe(round.fp);
    expect(montageOfRound(other)).toBe(montageOfRound(round));
    expect(montageOfRound(await parse({ audio: undefined, options: undefined }))).toBe(montageOfRound(round));
  });

  it("sums the same window by window as in one pass", async () => {
    const round = await parse({ master: -2 });
    const whole = await pcm(round, 0, 12);
    expect(whole.length).toBe(12 * RATE * 2);
    expect(peak(whole, 0, 12)).toBeGreaterThan(0.05);
    const parts: number[] = [];
    for (const [a, b] of [[0, 4], [4, 5], [5, 8], [8, 12]]) for (const v of await pcm(round, a, b)) parts.push(v);
    expect(parts.length).toBe(whole.length);
    expect(worst(Float32Array.from(parts), whole)).toBeLessThan(2e-4);
  }, 60_000);

  /** Composes the windows as the engine would (one ffmpeg run each) into a folder of segments. */
  async function compose(round: LiveRound, windows: [number, number][], encoder: "libx264" | "h264_videotoolbox") {
    const out = await fs.mkdtemp(path.join(tmp, "seg-"));
    for (const [a, b] of windows) execFileSync(ffmpeg!, buildArgs(round, a, b, out, { encoder, dropPackets: canDrop }), { stdio: "ignore" });
    return out;
  }
  /** Audio packet times of a segment, in the 90 kHz ticks of MPEG-TS. */
  const ticks = (file: string) => execFileSync(path.join(path.dirname(ffmpeg!), "ffprobe"), ["-v", "error", "-select_streams", "a", "-show_entries", "packet=pts", "-of", "csv=p=0", file], { encoding: "utf8" })
    .split("\n").map((l) => parseInt(l, 10)).filter(Number.isFinite);
  /** The segments [0, n) joined as a player takes them, decoded. */
  async function joined(dir_: string, n: number): Promise<Float32Array> {
    const all = path.join(dir_, "all.ts"), raw = path.join(dir_, "all.f32");
    await fs.writeFile(all, Buffer.concat(await Promise.all(Array.from({ length: n }, (_, i) => fs.readFile(path.join(dir_, `${i}.ts`))))));
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-i", all, "-map", "0:a", "-f", "f32le", raw]);
    const buf = await fs.readFile(raw);
    // the first packet is second 0 (the priming one is left out)
    return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  }
  const rms = (a: Float32Array, b: Float32Array) => Math.sqrt(a.reduce((sum, v, i) => sum + (v - b[i]!) ** 2, 0) / a.length);
  const encoders = process.platform === "darwin" ? (["libx264", "h264_videotoolbox"] as const) : (["libx264"] as const);

  it.skipIf(!canDrop).each(encoders)("keeps one AAC packet grid across runs and after a seek, at every start and end (%s)", async (encoder) => {
    // 17.5 s: a boundary that falls on a packet (8 s = 375 packets), a last second that is not whole
    const round = await parse({ duration: 17.5, layers: [{ ...video, end: 17.5 }], audio: [voice, { ...music, gain: undefined }].map((t) => ({ ...t, clips: [{ start: 0, end: 17.5, srcStart: 0 }] })) });
    const runs = await compose(round, [[0, 4], [4, 8], [8, 9], [9, 18]], encoder);
    const seek = await compose(round, [[7, 12]], encoder);
    const one = await compose(round, [[0, 18]], encoder);
    const at = (t: number) => Math.ceil((t * RATE) / 1024 - 1e-6);
    const all: number[] = [];
    for (let n = 0; n < 18; n++) {
      const got = ticks(path.join(runs, `${n}.ts`));
      // the packets that start in its second; 1 s of timestamp base = 90000, a packet = 1920
      const first = at(n), after = at(n === 17 ? 17.5 : n + 1);
      expect([got[0], got.at(-1), got.length], `segment ${n}`).toEqual([90_000 + first * 1920, 90_000 + (after - 1) * 1920, after - first]);
      expect(ticks(path.join(one, `${n}.ts`)), `segment ${n} of one long run`).toEqual(got);
      if (n >= 7 && n < 12) expect(ticks(path.join(seek, `${n}.ts`)), `segment ${n} after a seek`).toEqual(got);
      all.push(...got);
    }
    expect(all.every((t, i) => i === 0 || t - all[i - 1]! === 1920)).toBe(true);
    for (const d of [runs, seek, one]) await fs.rm(d, { recursive: true });
  }, 120_000);

  it.skipIf(!canDrop).each([["a continuous tone", "voice.wav"], ["noise", "noise.wav"], ["a single m4a", "noise.m4a"]] as const)("decodes across the run joins as in one pass: %s", async (_what, file) => {
    const single = file.endsWith(".m4a");
    const audio = single ? { path: file } : [{ ...voice, path: file, clips: [{ start: 0, end: 12, srcStart: 0.5 }] }];
    const round = await parse({ audio, options: undefined });
    const reference = await pcm(round, 0, 12);
    const runs = await compose(round, [[0, 3], [3, 7], [7, 12]], "libx264");
    const got = await joined(runs, 12);
    expect(got.length).toBeGreaterThanOrEqual(reference.length);
    const whole = await compose(round, [[0, 12]], "libx264");
    const onePass = await joined(whole, 12);
    const around = (x: Float32Array, t: number) => x.subarray(Math.round((t - 0.05) * RATE) * 2, Math.round((t + 0.05) * RATE) * 2);
    // codec noise is what one run of the same encoder leaves against the sum
    const noise = rms(onePass.subarray(0, reference.length), reference);
    for (const t of [3, 7]) expect(rms(around(got, t), around(reference, t)), `join at ${t} s, codec noise ${noise}`).toBeLessThan(noise * 2 + 1e-3);
    // nothing lost or repeated at the start nor at the end
    // the first packet, decoded without the priming one before it, is a 21 ms fade in: compared from there on
    for (const [a, b] of [[0.025, 0.075], [11.95, 12]]) {
      const cut = (x: Float32Array) => x.subarray(Math.round(a! * RATE) * 2, Math.round(b! * RATE) * 2);
      expect(rms(cut(got), cut(reference)), `from ${a} s`).toBeLessThan(noise * 2 + 1e-3);
    }
    for (const d of [runs, whole]) await fs.rm(d, { recursive: true });
  }, 120_000);

  it("counts each PID of each segment from 0 to 15, so any two follow each other, and loses nothing", async () => {
    const { evenCounters } = await import("./live-ts.js");
    const round = await parse({ audio: [voice], options: undefined });
    const runs = await compose(round, [[0, 4]], "libx264");
    const packets = (file: string) => execFileSync(path.join(path.dirname(ffmpeg!), "ffprobe"), ["-v", "error", "-show_entries", "packet=codec_type,pts,dts,size,data_hash", "-show_data_hash", "md5", "-of", "csv=p=0", file]).toString();
    for (let n = 0; n < 4; n++) {
      const file = path.join(runs, `${n}.ts`);
      const even = evenCounters(await fs.readFile(file));
      const counters = new Map<number, number[]>();
      for (let at = 0; at < even.length; at += 188) {
        const pid = ((even[at + 1]! & 0x1f) << 8) | even[at + 2]!;
        if (even[at + 3]! & 0x10) counters.set(pid, [...(counters.get(pid) ?? []), even[at + 3]! & 15]);
      }
      expect(counters.size).toBeGreaterThanOrEqual(4); // tables, picture and sound
      for (const [pid, cc] of counters) {
        expect(cc.length % 16, `pid ${pid} of ${n}`).toBe(0);
        expect(cc.every((c, i) => c === i % 16), `pid ${pid} of ${n}`).toBe(true);
      }
      await fs.writeFile(path.join(runs, "even.ts"), even);
      expect(packets(path.join(runs, "even.ts"))).toBe(packets(file));
    }
    await fs.rm(runs, { recursive: true });
  }, 60_000);

  it("remuxes each segment so that the page places both tracks at their time", async () => {
    const { LiveEngine } = await import("./live.js");
    const round = await parse({ audio: [voice], options: undefined });
    for (const encoder of encoders) {
      const runs = await compose(round, [[0, 4]], encoder);
      const engine = new LiveEngine({ cacheDir: path.join(tmp, "cache-remux") });
      for (const n of [0, 1, 3]) {
        const mp4 = await engine.remux(path.join(runs, `${n}.ts`));
        const bytes = await fs.readFile(mp4);
        // the header carries the AAC config (LC, 48 kHz, stereo): without it desktop Chrome refuses the first segment
        expect(bytes.includes(Buffer.from([0x05, 0x80, 0x80, 0x80, 0x02, 0x11, 0x90])), `${encoder} ${n}`).toBe(true);
        // without `noise=drop` each file counts from its own first timestamp: only the header is the same
        const starts = canDrop ? tfdt(bytes) : null;
        if (starts) {
          expect(starts.video, `${encoder} ${n}`).toBeCloseTo(0, 3);
          const first = Math.ceil((n * RATE) / 1024) * 1024 - n * RATE;
          expect(starts.audio, `${encoder} ${n}`).toBeCloseTo(first / RATE, 4);
        }
        await fs.rm(mp4);
      }
      await engine.close();
      await fs.rm(runs, { recursive: true });
    }
  }, 120_000);

  it("follows the gain curve, and an option that is off is silence of that track", async () => {
    const only = await parse({ audio: [music], options: undefined });
    const flat = await pcm(await parse({ audio: [{ ...music, gain: undefined }], options: undefined }), 0, 12);
    const curve = await pcm(only, 0, 12);
    const unit = peak(flat, 6, 7);
    expect(peak(curve, 0, 0.49)).toBe(0); // before its clip
    for (const t of [1, 1.75, 2.6, 3.5, 5, 6, 11.5]) {
      const got = peak(curve, t - 0.005, t + 0.005) / unit;
      const want = amplitude(gainAt(only.tracks![0]!.gain, t));
      expect(Math.abs(20 * Math.log10(got / want)), `at ${t} s: ${got} for ${want}`).toBeLessThan(1);
    }
    const round = await parse();
    const off = await pcm(withOptions(round, { music: false }), 0, 12);
    expect(worst(off, await pcm(await parse({ audio: [voice], options: undefined }), 0, 12))).toBe(0);
    expect(worst(off, await pcm(round, 0, 12))).toBeGreaterThan(0.01);
    // a clip that runs past its file is silence there, and the next one stays in place
    const short = await pcm(await parse({ audio: [{ ...voice, clips: [{ start: 0, end: 3, srcStart: 13 }, { start: 3, end: 4, srcStart: 13.5 }, { start: 6, end: 7, srcStart: 40 }, { start: 8, end: 9, srcStart: 1 }] }], options: undefined }), 0, 12);
    expect(short.length).toBe(12 * RATE * 2);
    expect(peak(short, 1.01, 3)).toBe(0);
    expect(peak(short, 3.1, 3.4)).toBeGreaterThan(0.05);
    expect(peak(short, 6, 7.99)).toBe(0);
    expect(peak(short, 8.01, 8.1)).toBeGreaterThan(0.05);
  }, 60_000);

  it("bounds the inputs and the graph of a window", async () => {
    // forward cuts share an input; jumps back open their own
    const forward = Array.from({ length: 200 }, (_, i) => ({ start: i * 0.05, end: i * 0.05 + 0.05, srcStart: i * 0.06 }));
    const round = await parse({ audio: [{ ...voice, clips: forward }], options: undefined });
    expect(planAudio(round.tracks!, 0, 0, 12)).toHaveLength(1);
    expect((await pcm(round, 0, 12)).length).toBe(12 * RATE * 2);
    const back = forward.map((c, i) => ({ ...c, srcStart: (200 - i) * 0.05 }));
    await expect(parse({ audio: [{ ...voice, clips: back }, music] })).resolves.toBeTruthy();
    const dense = Array.from({ length: 40 }, (_, i) => ({ start: i * 0.02, end: i * 0.02 + 0.02, srcStart: (40 - i) * 0.1 }));
    await expect(parse({ audio: [{ ...voice, clips: dense }, music] })).rejects.toThrow(/audio inputs in one second, at most 32/);
    // every key of the limit inside one window
    const keys = Array.from({ length: 5000 }, (_, i) => [i * 0.002, i % 2 ? -6 : -18]);
    const many = await parse({ audio: [{ ...music, group: undefined, gain: keys }], options: undefined });
    expect((await pcm(many, 0, 12)).length).toBe(12 * RATE * 2);
  }, 60_000);

  const api = async (url: string, body?: unknown) => {
    const res = await fetch(`${srv.url}${url}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };

  it("lists the tracks, toggles them and draws the waveform of each", async () => {
    const opened = await api(`/api/live/review?dir=${encodeURIComponent(`proj/${STEM}_v01.round`)}`, {});
    expect(opened.body.tracks, JSON.stringify(opened.body)).toEqual([
      { id: "voice", label: "Voice", on: true, waveform: true, volume: 0, clips: voice.clips.map((c) => ({ start: c.start, end: c.end })) },
      { id: "music", label: "Music", on: true, waveform: true, volume: 0, clips: [{ start: 0.5, end: 12 }] },
    ]);
    const rid = opened.body.rid as string;
    const off = await api(`/api/reviews/${rid}/options`, { id: "music", value: false });
    expect(off.body.tracks.map((t: any) => t.on)).toEqual([true, false]);
    expect(off.body.fp).not.toBe(opened.body.fp);
    const seg = await fetch(`${srv.url}${off.body.playlist.replace("VIEWER", "ab".repeat(8)).replace("index.m3u8", "0.ts")}`);
    expect(seg.status).toBe(200);
    await api(`/api/reviews/${rid}/options`, { id: "music", value: true });
    expect((await api(`/api/reviews/${rid}`)).body.live.tracks).toHaveLength(2);

    const wave = await api(`/api/reviews/${rid}/tracks/music/waveform?buckets=120`);
    expect(wave.status, JSON.stringify(wave.body)).toBe(200);
    expect(wave.body.duration).toBe(12);
    // 10 buckets a second: silent before the clip, louder at -12 than at -24
    expect(wave.body.peaks.slice(0, 5)).toEqual([0, 0, 0, 0, 0]);
    expect(wave.body.peaks[40] / wave.body.peaks[80]).toBeGreaterThan(3);
    expect((await api(`/api/reviews/${rid}/tracks/nope/waveform`)).status).toBe(404);
    expect((await api(`/api/reviews/${rid}/tracks/constructor/waveform`)).status).toBe(404);
    const { mayCall } = await import("./capabilities.js");
    expect(mayCall("reviewer", "GET", `/api/reviews/${STEM}_v01/tracks/music/waveform`)).toBe(false);
    expect(mayCall("owner", "GET", `/api/reviews/${STEM}_v01/tracks/music/waveform`)).toBe(true);
    expect((await api("/api/health")).body.supports).toContain("live.audio-tracks");
  }, 60_000);

  it("adds the owner's volume to a track, and silence stays silence", async () => {
    const round = await parse({ audio: [music], options: undefined, master: -2 });
    expect(withVolumes(round, { music: 0, other: 3 })).toBe(round);
    const louder = withVolumes(round, { music: 6 });
    expect(louder.fp).not.toBe(round.fp);
    const [was, now] = [await pcm(round, 0, 12), await pcm(louder, 0, 12)];
    // along the ramp, on the held level and between: the same 6 dB
    for (const t of [1.75, 3.5, 5, 6]) expect(20 * Math.log10(peak(now, t, t + 0.01) / peak(was, t, t + 0.01))).toBeCloseTo(6, 1);
    const silent = await parse({ audio: [{ ...music, gain: [[0, -60], [6, -60], [8, -12]] }], options: undefined });
    expect(peak(await pcm(withVolumes(silent, { music: 12 }), 0, 12), 0, 6)).toBe(0);
    const single = await parse({ audio: { path: "voice.wav" }, options: undefined });
    expect(withVolumes(single, { voice: 6 })).toBe(single);
  }, 60_000);

  it("keeps the volume across versions, one of them with a single mix, and tells it", async () => {
    const place = path.join(tmp, "series");
    const round = async (n: number, m: unknown) => {
      const d = path.join(place, `${STEM}_v0${n}.round`);
      await fs.mkdir(d, { recursive: true });
      for (const f of ["cam.mp4", "voice.wav", "music.m4a"]) await fs.copyFile(path.join(dir, f), path.join(d, f));
      await fs.writeFile(path.join(d, "manifest.json"), JSON.stringify(m));
      const opened = await api(`/api/live/review?dir=${encodeURIComponent(`series/${STEM}_v0${n}.round`)}`, {});
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      return { ...opened.body, review: path.join(place, "review", `${STEM}_v0${n}`) };
    };
    const volumes = async (reviewDir: string) => volumeValues(await readVolumesState(reviewDir));
    const cli = (...a: string[]) => execFileSync(process.execPath, ["--import", "tsx", path.resolve("src/cli/index.ts"), ...a], { encoding: "utf8" });

    const one = await round(1, manifest());
    expect(one.tracks.map((t: any) => t.volume)).toEqual([0, 0]);
    const set = await api(`/api/reviews/${one.rid}/volumes`, { id: "music", db: 3 });
    expect(set.body.tracks?.map((t: any) => t.volume), JSON.stringify(set.body)).toEqual([0, 3]);
    expect(set.body.fp).not.toBe(one.fp);
    await api(`/api/reviews/${one.rid}/volumes`, { id: "music", db: 3 }); // the same again: nothing new
    for (const body of [{ id: "nope", db: 1 }, { id: "constructor", db: 1 }, { id: "music", db: 13 }, { id: "music", db: -25 }, { id: "music", db: 1.5 }, { id: "music" }]) {
      expect((await api(`/api/reviews/${one.rid}/volumes`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await readEvents(one.review)).filter((e) => e.type === "review.volumes_changed").map((e) => e.data)).toEqual([{ volumes: { voice: 0, music: 3 } }]);
    expect(await volumes(one.review)).toEqual({ voice: 0, music: 3 });

    const mixed = await round(2, manifest({ audio: { path: "voice.wav" }, options: undefined }));
    expect(mixed.tracks).toBeUndefined();
    expect(await volumes(mixed.review)).toEqual({ music: 3 });
    expect(JSON.parse(cli("list", mixed.review, "--json")).volumes).toEqual({ music: 3 });
    expect(cli("list", mixed.review)).toContain("volumes: music=3dB");
    expect((await api(`/api/reviews/${mixed.rid}/volumes`, { id: "music", db: 0 })).status).toBe(400);
    // the same picture and sound as without any volume
    const plain = await parseManifest(manifest({ audio: { path: "voice.wav" }, options: undefined }), path.join(place, `${STEM}_v02.round`));
    expect(mixed.fp).toBe(plain.fp);

    const back = await round(3, manifest({ audio: [voice, { ...music, id: "music" }] }));
    expect(back.tracks.map((t: any) => t.volume)).toEqual([0, 3]);
    // a version without that track keeps the value, without listing it, and hands it on
    const without = await round(4, manifest({ audio: [voice], options: undefined }));
    expect(await volumes(without.review)).toEqual({ voice: 0 });
    expect((await readVolumesState(without.review)).volumes).toEqual({ music: 3 });
    // and back to 0 in one touch is a value like any other: the next version takes it, not the older 3
    const last = await round(5, manifest());
    expect((await api(`/api/reviews/${last.rid}/volumes`, { id: "music", db: 0 })).body.tracks[1].volume).toBe(0);
    expect((await round(6, manifest())).tracks[1].volume).toBe(0);
    const { mayCall } = await import("./capabilities.js");
    expect(mayCall("reviewer", "POST", `/api/reviews/${STEM}_v01/volumes`)).toBe(false);
    expect(mayCall("owner", "POST", `/api/reviews/${STEM}_v01/volumes`)).toBe(true);
    expect((await api("/api/health")).body.supports).toContain("live.track-volume");
  }, 120_000);

  it("takes only a render that declares the approved audio", async () => {
    await fs.writeFile(path.join(proj, "proyecto.json"), JSON.stringify({ kind: "frameback.project", schemaVersion: 1, name: "Proj", pieces: [{ id: "yt" }] }));
    const yt = path.join(proj, "entregas", "yt");
    const round = path.join(yt, `${STEM}_v02.round`);
    await fs.mkdir(yt, { recursive: true });
    await fs.cp(dir, round, { recursive: true });
    const sfx = { id: "sfx", label: "Effects", path: "voice.wav", group: "sfx", clips: [{ start: 1, end: 2, srcStart: 0 }] };
    const approved = manifest({ master: -2, audio: [voice, music, sfx], options: [{ id: "music", label: "Music", groups: ["music"], default: true }, { id: "sfx", label: "Effects", groups: ["sfx"], default: false }] });
    await fs.writeFile(path.join(round, "manifest.json"), JSON.stringify(approved));
    const file = `entregas/yt/${STEM}_v02.round`;
    const opened = await api(`/api/live/review?dir=${encodeURIComponent(`proj/${file}`)}`, {});
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    await api(`/api/reviews/${opened.body.rid}/volumes`, { id: "music", db: -6 });
    const dry = await api("/api/project/final", { path: "proj", file, dryRun: true });
    const done = await api("/api/project/final", { path: "proj", file, seen: dry.body.seen });
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ requested: true });
    const requested = (await readEvents(path.join(yt, "review", `${STEM}_v02`))).find((e) => e.type === "review.final_requested")!;
    expect(requested.data!.volumes).toEqual({ voice: 0, music: -6, sfx: 0 });
    // the audio and the volume change after the approval: what was approved is what counts
    await fs.writeFile(path.join(round, "manifest.json"), JSON.stringify({ ...approved, audio: [voice, { ...music, gain: [[0, 0]] }, sfx] }));
    await api(`/api/reviews/${opened.body.rid}/volumes`, { id: "music", db: 5 });

    const render = path.join(yt, `${STEM}_v03.mp4`);
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=10:d=12", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", render]);
    const declared = { id: "music", path: music.path, clips: music.clips, gain: music.gain, volume: -6 };
    const spoken = { id: "voice", path: voice.path, clips: voice.clips };
    const deliver = async (audioTracks?: unknown) => {
      await fs.writeFile(render.replace(".mp4", ".timeline.json"), JSON.stringify({ schemaVersion: 1, video: path.basename(render), duration: 12, tracks: [], renderOf: `${STEM}_v02.round`, options: { music: true, sfx: false }, ...(audioTracks ? { audioTracks } : {}) }));
      return deliverFullRenderAt(render).then(() => "delivered", (e) => `${(e as { code: string }).code}: ${(e as Error).message}`);
    };
    const refused: [unknown, RegExp][] = [
      [undefined, /no audioTracks/],
      [{ tracks: [spoken, declared] }, /master should be -2/],
      [{ master: -2, tracks: [spoken] }, /track 'music' is missing/],
      [{ master: -2, tracks: [spoken, declared, { ...sfx, group: undefined, label: undefined }] }, /track 'sfx' is not one/],
      [{ master: -2, tracks: [spoken, spoken, declared] }, /track 'voice' is not one/],
      [{ master: -2, tracks: [spoken, { ...declared, gain: [[0, 0]] }] }, /track 'music': its gain/],
      [{ master: -2, tracks: [spoken, { ...declared, gain: undefined }] }, /track 'music': its gain/],
      [{ master: -2, tracks: [{ ...spoken, path: "other.wav" }, declared] }, /track 'voice': path/],
      [{ master: -2, tracks: [spoken, { ...declared, volume: undefined }] }, /track 'music': volume should be -6/],
      [{ master: -2, tracks: [spoken, { ...declared, volume: 5 }] }, /track 'music': volume should be -6/],
      [{ master: -2, tracks: [{ ...spoken, clips: [...voice.clips.slice(0, 2), { ...voice.clips[2], srcStart: 0.3 }] }, declared] }, /track 'voice': its clips/],
    ];
    for (const [audioTracks, why] of refused) {
      const got = await deliver(audioTracks);
      expect(got).toMatch(/^audio_tracks_differ: /);
      expect(got).toMatch(why);
    }
    // any order, and within the tolerance
    expect(await deliver({ master: -2.0000001, tracks: [{ ...declared, gain: music.gain.map(([t, db]) => [t! + 5e-7, db]) }, { ...spoken, clips: [...voice.clips].reverse(), gain: [] }] })).toBe("delivered");
    const state = JSON.parse(await fs.readFile(path.join(proj, ".frameback", "drafts.json"), "utf8"));
    expect(state.requests.yt.audioTracks, "kept while the request is open").toBeDefined();

    // a version with a single mix: the carried volume is shown, not asked for, and nothing about audio is compared
    const next = path.join(yt, `${STEM}_v04.round`);
    await fs.cp(dir, next, { recursive: true });
    await fs.writeFile(path.join(next, "manifest.json"), JSON.stringify(manifest({ audio: { path: "voice.wav" }, options: undefined })));
    const mixed = `entregas/yt/${STEM}_v04.round`;
    expect((await api(`/api/live/review?dir=${encodeURIComponent(`proj/${mixed}`)}`, {})).status).toBe(200);
    const look = await api("/api/project/final", { path: "proj", file: mixed, dryRun: true });
    expect((await api("/api/project/final", { path: "proj", file: mixed, seen: look.body.seen })).body).toMatchObject({ requested: true });
    const review = path.join(yt, "review", `${STEM}_v04`);
    expect(volumeValues(await readVolumesState(review))).toEqual({ music: 5 });
    expect((await readEvents(review)).find((e) => e.type === "review.final_requested")!.data).not.toHaveProperty("volumes");
    const final = path.join(yt, `${STEM}_v05.mp4`);
    await fs.copyFile(render, final);
    await fs.writeFile(final.replace(".mp4", ".timeline.json"), JSON.stringify({ schemaVersion: 1, video: path.basename(final), duration: 12, tracks: [], renderOf: `${STEM}_v04.round` }));
    await expect(deliverFullRenderAt(final)).resolves.toMatchObject({ ready: true });
  }, 60_000);
});
