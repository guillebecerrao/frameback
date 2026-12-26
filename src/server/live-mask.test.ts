/** BL-172: a masked video layer shows nothing outside its box and its round corners, odd positions and sizes included. */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findBinary } from "../core/probe.js";
import { buildArgs, parseManifest } from "./live.js";

const ffmpeg = await findBinary("ffmpeg");
const W = 320, H = 180;

describe.skipIf(!ffmpeg || process.platform === "win32")("the mask of a video layer, to the pixel", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-mask-")));
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=white:s=640x360:r=30:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(dir, "w.mp4")]);
  }, 60_000);
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** the first composed frame as grey, before any video codec */
  async function frame(box: number[], radius: number, moving: boolean): Promise<Buffer> {
    const layer = { kind: "video", source: "a", start: 0, end: 2, srcStart: 0, box, radius, fit: "cover", ...(moving ? { keys: [{ t: 0, box }, { t: 2, box: [box[0] + 40, box[1], box[2], box[3]] }] } : {}) };
    const round = await parseManifest({ version: 1, duration: 2, fps: 30, size: [W, H], sources: { a: { path: "w.mp4" } }, layers: [layer] }, dir);
    const args = buildArgs(round, 0, 1, dir, { encoder: "libx264" });
    return execFileSync(ffmpeg!, [...args.slice(0, args.indexOf("-map")), "-map", "[vout]", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-", "-map", "[aout]", "-f", "null", "-"], { maxBuffer: 1 << 26 });
  }

  it.each([
    ["even box, odd radius", [40, 20, 200, 120], 21, false],
    ["odd position", [41, 21, 200, 120], 21, false],
    ["odd size", [40, 20, 201, 121], 21, false],
    ["all odd", [29, 21, 203, 119], 21, false],
    ["all odd, moving", [29, 21, 203, 119], 21, true],
  ])("%s", async (_name, box, radius, moving) => {
    const raw = await frame(box as number[], radius as number, moving as boolean);
    const [bx, by, bw, bh] = box as number[];
    const r = radius as number;
    const outside: string[] = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (raw[y * W + x] < 60) continue;
      const dx = Math.max(bx + r - (x + 0.5), x + 0.5 - (bx + bw - r), 0), dy = Math.max(by + r - (y + 0.5), y + 0.5 - (by + bh - r), 0);
      if (x < bx || y < by || x >= bx + bw || y >= by + bh || Math.hypot(dx, dy) > r + 0.8) outside.push(`${x},${y}`);
    }
    expect(outside).toEqual([]);
    // and the box is filled up to its four edges
    for (const [x, y] of [[bx, by + bh / 2], [bx + bw - 1, by + bh / 2], [bx + bw / 2, by], [bx + bw / 2, by + bh - 1]]) {
      expect(raw[Math.floor(y) * W + Math.floor(x)], `${x},${y}`).toBeGreaterThan(200);
    }
  }, 60_000);
});
